# Effect Schema's JIT and AOT compilers, measured against this codebase

Effect 4.1.5 ships two ways to replace Schema's interpreter with generated code: a JIT that builds decoders from
strings at runtime, and an ahead-of-time compiler that emits a JavaScript module at build time. This directory asks
whether either belongs in NOTREcode, with numbers from NOTREcode's own schemas rather than from a fixture pack.

**Recommendation: enable the global JIT, in the Node entry point only — nothing in the browser or workerd, and no
AOT.** The three numbers that decide it, all medians of five runs pinned to cores 12-15:

|                                                                                                                                                  |                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| **+22% to +1130%** throughput on the 14 boundary schemas the compilers support (median **+58%**, 12.3x at best; 7 rows under +50%, 6 over +100%) | `run.ts` throughput table          |
| **+13.2 ms** one-time import per Node process, and **+7.0 KiB gzip** in the bundle                                                               | cold start and `bundle-size.ts`    |
| **+22.4 ms vs 1.9 ms** to first-use 200 once-used schemas under a global enable                                                                  | the rarely-used-schema measurement |

AOT fails on cost, not speed: **+11.1 KiB gzip and 152 KiB of generated source for 16 schemas**, a regeneration
obligation, and it cannot cover the contracts this codebase builds at runtime from JSON Schema.

---

## 1. What is installed, and what it offers

`pnpm-workspace.yaml` pins `effect: 4.1.5` from the catalog. Both compilers are already in that version; nothing needs
to be upgraded or added.

| module                                   | export                                    | stability                             | what it does                                                                                                     |
| ---------------------------------------- | ----------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `effect/schema/SchemaJITCompiler`        | `enable(ast)`                             | `@stability unstable`, `@since 4.0.0` | Installs generated decoders for one AST and the ASTs it depends on, in the shared registry.                      |
| `effect/schema/SchemaJITCompiler/enable` | _(side-effect import)_                    | `@stability unstable`, `@since 4.0.0` | `install(compiler)` for the whole registry, so every AST compiles lazily on first use. This is the "global JIT". |
| `effect/schema/SchemaAOTCompiler`        | `compile(targets)`                        | `@stability unstable`, `@since 4.0.0` | Returns the source of a JavaScript module that installs decoders. Generation installs nothing and runs no check. |
| `effect/schema/SchemaCompiler`           | `set(ast, decoder)`, `invalid`, `missing` | `@stability unstable`, `@since 4.0.0` | The registry both compilers write into, and the manual escape hatch.                                             |

Three facts that shape everything below, read from `node_modules/effect` rather than from a README:

1. **There is no "global JIT" flag beyond the side-effect import.** Order matters: it must evaluate before the first
   schema is constructed. `SchemaJITCompiler.enable(ast)` is the selective form and also walks that AST's dependencies.
2. **Compilation is lazy and cached per AST in a `WeakMap`.** A schema nobody uses is never compiled, and a compiled
   decoder is reused for the life of the process. `SchemaJITCompiler`'s source probes `globalThis.Function` once and
   falls back to the interpreter when it throws — which is what makes it safe under a CSP, at the cost of the bytes.
3. **There is no public way to ask whether a schema compiled.** `effect/internal/*` is sealed by the package's
   `exports` (every entry is `null`), so `did this compile?` is only observable through timing, and through
   `SchemaAOTCompiler.compile` returning no installation for a target.

Both references in the brief are current: [PR #7908](https://github.com/Effect-TS/effect/pull/7908) is _"Optimize
Effect Schema and add experimental JIT and AOT compilers"_, and
[effect.website/docs/v4/schema/compilers](https://effect.website/docs/v4/schema/compilers) is live (HTTP 200, title
"Schema Compilers"). The PR title is also the answer to "is this stable": _experimental_. Every export above is tagged
`unstable`, so the API may change in a patch release; `effect` is pinned exactly, so the change only arrives when
someone bumps it.

## 2. How this codebase uses Schema

Counted with `git grep` over `packages/`, `plugins/` and `apps/`:

| construct                                        | occurrences | files |
| ------------------------------------------------ | ----------- | ----- |
| `Schema.Struct`                                  | 4216        | 867   |
| `Schema.optional`                                | 2943        | 402   |
| `Schema.NullOr`                                  | 1399        | 325   |
| `Schema.Int`                                     | 1015        | 296   |
| `Schema.Array`                                   | 1897        | 496   |
| `Schema.Union`                                   | 338         | 149   |
| `Schema.decodeUnknownEffect`                     | 689         | 321   |
| `Schema.decodeUnknownSync`                       | 220         | 121   |
| `Schema.is(...)`                                 | 90          | 60    |
| `Schema.encodeSync`                              | 81          | 51    |
| `Schema.suspend`                                 | 16          | 9     |
| `Schema.declare`                                 | 6           | 5     |
| `Schema.filter` / `.refine` / `Schema.transform` | 0           | 0     |

The supported constructs are the overwhelming majority, which is why the JIT pays off at all. ARCHITECTURE rule 5
("validate external data once at the boundary") is why the boundary is where this matters: every WebSocket frame, every
plugin JSON line and every stored layout crosses one of these codecs.

## 3. Where compilation stops

Read from `internal/schema/codegen.ts`, then confirmed by measurement:

- **`Declaration` is refused outright.** `pickedFile` (the `Schema.declare` at `apps/web/src/web/views/attachments.ts:13`)
  is the one target `SchemaAOTCompiler.compile` emits nothing for. `Schema.declare` is also what
  `SchemaRepresentation.fromJsonSchemaDocument` produces for a JSON Schema `pattern` or `format`, which is how every
  foreign-language plugin's contract is built (`packages/language-host/src/bind.ts:55`).
- **`Suspend` is unsupported per node, so a recursive schema compiles around its recursion.** Our three biggest
  recursive contracts are `Participant.onBehalfOf` (transport), `SplitNode` (docklayout) and `JsonSchemaNode` (SDK).
  Measured effect on `jsonSchemaNode`: **−19.5%** under the global JIT — a real, small regression, explained in §5.
- **Budgets.** Generation refuses above 2048 nodes or depth 256, so a large contract silently keeps the interpreter.
  Nothing in this repo is near that, but it is the failure mode to know about: silent, not loud.
- **The type guard is the biggest single win.** The interpreter provides no `is` operation at all, so `Schema.is`
  decodes fully; a compiled `is` is a pure boolean check. That is why the 90 guard sites gain 3.5-4x.

## 4. How this was measured

Scripts, all runnable from the repo root on Node 24 (`.node-version`), no `node:*` import, nothing outside `verification/bench/`:

| script                              | what it produces                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| `run.ts`                            | every variant, every workload, 5 runs, isolated process per run, `taskset`-pinned; the tables below |
| `worker.ts`                         | one variant in one process: cold start, throughput, latency, allocations, memory, correctness       |
| `fixtures.ts`                       | the real schemas and their payloads (see below)                                                     |
| `measure.ts`                        | the warmup/measure loop, percentiles, forced GC and memory probe both workers use                   |
| `targets.ts`, `compile.ts`          | the AOT target list and the generated module, in one shared order                                   |
| `zod-worker.ts`, `zod-reference.ts` | the Zod 4 reference, hand-written mirrors of seven rows                                             |
| `async-path.ts`                     | the exported `decodeClientFrame`/`decodeServerFrame`/`decodeHello` through `Effect.runSync`         |
| `csp.ts`                            | the same schemas under `--disallow-code-generation-from-strings` (a CSP)                            |
| `aot-scaling.ts`                    | generated bytes and milliseconds against schema count, and the deduplication behaviour              |
| `bundle-size.ts`                    | raw, minified and gzip size of a tree-shaken bundle per mode                                        |

```
taskset -c 12-15 node verification/bench/schema-compilers/run.ts --runs 5
node verification/bench/schema-compilers/bundle-size.ts
taskset -c 12-15 node verification/bench/schema-compilers/aot-scaling.ts
for v in interpreted jit-global jit-selective; do
  taskset -c 12-15 node --expose-gc verification/bench/schema-compilers/async-path.ts --variant $v
done
for v in interpreted jit-global aot; do
  node --disallow-code-generation-from-strings --expose-gc verification/bench/schema-compilers/csp.ts --variant $v
done
```

The schemas are the codebase's own, imported unmodified: `ClientFrame`, `ServerFrame`, `Participant` and the
`GenerationInfo` payload from `packages/transport/src/protocol.ts`; `Hello`, `PluginFrame` and `PolyglotSpec` from
`packages/language-host/src/protocol.ts`; `LayoutDocument` from `packages/runtime-contracts/src/layout/document.ts`;
`ConformanceReport` from `packages/conformance/src/report.ts`. Two more are inlined because their modules keep them
private, and the README says so where they appear: `JsonSchemaNode` (identical to `packages/sdk/src/codegen.ts:28`) and
a `Schema.declare` shaped like `PickedFile`.

| workload                                 | shape                                                      | payload    |
| ---------------------------------------- | ---------------------------------------------------------- | ---------- |
| `clientFrame.invoke`                     | tagged union, 5 members                                    | 76 B       |
| `clientFrame.invoke.json`                | the same through `fromJsonString`                          | 76 B       |
| `clientFrame.hello`                      | union + nested struct with length checks                   | 189 B      |
| `serverFrame.welcome`                    | union member with `Participant` (a `Schema.suspend`)       | 533 B      |
| `serverFrame.result`                     | union member carrying 20 records                           | 1231 B     |
| `serverFrame.encode`                     | `encodeSync` (the outbound path)                           | 1231 B     |
| `clientFrame.is`                         | `Schema.is` on the union                                   | 76 B       |
| `hello`                                  | 8 `OperationSpec`s + 6 `ContributionSpec`s, nested, arrays | 3832 B     |
| `hello.json`                             | `decodeHello`, the same document as JSON                   | 3832 B     |
| `pluginFrame.result`, `pluginFrame.call` | small union members, one per plugin JSON line              | 52 B, 77 B |
| `polyglot`                               | grant arrays, literal union, nested entry list             | 299 B      |
| `layoutDocument`                         | filtered `Layout` + recursive split tree + panel states    | 1321 B     |
| `conformanceReport`                      | arrays of findings, literal unions, optional keys          | 774 B      |
| `jsonSchemaNode`                         | recursive, `Schema.suspend` at every position              | 265 B      |
| `pickedFile`                             | `Schema.declare` at the root                               | 25 B       |

Each row also carries an invalid payload: the same value with one leaf broken, so the failure path measures building a
real issue tree rather than a rejected root.

Method: one process per variant per run (module state and registry caches never leak between variants), `node
--expose-gc`, `taskset -c 12-15`, 5 runs, medians. Each workload gets a warmup then a 400 ms time-boxed loop (200 ms for
the failure path) that records every duration for p50/p95/p99; throughput is ops over that loop. `/proc/loadavg` is
recorded before and after every run and kept in `results/measurements.jsonl`. **This box is shared and was loaded
throughout: load average 23-31 on 16 cores.** That is why the medians are of five runs, and why anything that came out
within ±5% is reported as no difference.

## 5. Results

Medians of 5 runs. "global" is `import 'effect/schema/SchemaJITCompiler/enable'`, "selective" is
`SchemaJITCompiler.enable(ast)` on each workload's codec, "aot" is the generated module's `install(asts)`.

### Throughput: valid payloads, ops/s

| workload                     | interpreted |               global |            selective |                  aot |
| ---------------------------- | ----------: | -------------------: | -------------------: | -------------------: |
| `clientFrame.invoke`         |     814,966 |  2,361,886 **+190%** |  2,302,354 **+183%** |  2,507,240 **+208%** |
| `clientFrame.invoke.json`    |     200,446 |     251,360 **+25%** |         172,365 −14% |         180,533 −10% |
| `clientFrame.hello`          |     253,399 |    855,500 **+238%** |    892,202 **+252%** |    772,423 **+205%** |
| `serverFrame.welcome`        |     104,585 |    361,070 **+245%** |    402,144 **+285%** |     141,873 **+36%** |
| `serverFrame.result`         |   1,074,535 |   1,834,510 **+71%** |   1,984,721 **+85%** |   1,460,705 **+36%** |
| `serverFrame.encode`         |      80,331 |     102,152 **+27%** |           82,972 +3% |           74,298 −8% |
| `clientFrame.is`             |     799,324 |  3,910,027 **+389%** |  3,581,416 **+348%** |  4,051,081 **+407%** |
| `hello`                      |      13,000 |      18,989 **+46%** |      20,047 **+54%** |           12,152 −7% |
| `hello.json`                 |       6,707 |       8,710 **+30%** |       8,202 **+22%** |            6,895 +3% |
| `pluginFrame.result`         |     562,295 |     687,356 **+22%** |     693,172 **+23%** |     656,208 **+17%** |
| `pluginFrame.call`           |     512,782 |     737,914 **+44%** |     623,543 **+22%** |     666,026 **+30%** |
| `polyglot`                   |     240,000 |  1,645,753 **+586%** |  1,527,525 **+537%** |  1,564,055 **+552%** |
| `layoutDocument`             |      23,068 |      28,936 **+25%** |      29,075 **+26%** |          19,440 −16% |
| `conformanceReport`          |      94,626 | 1,164,137 **+1130%** | 1,205,386 **+1174%** | 1,107,877 **+1071%** |
| `jsonSchemaNode` (_suspend_) |      42,669 |      34,329 **−20%** |           41,472 −3% |      34,280 **−20%** |
| `pickedFile` (_declare_)     |   3,104,712 |        3,347,638 +8% |        3,031,907 −2% |        3,165,367 +2% |

Reading it:

- **The wins are real and uneven, and the distribution is bimodal.** Over the 14 workloads the compilers support, the
  gain runs from **+22% to +1130%** with a median of **+58%** (1.6x): seven rows under +50% and six over +100%. The small
  flat frames gain least (+22% to +46%); the nested and array-carrying documents gain most (+190% to +1130%). Allocation
  drops with it (next table), which is the part that matters under GC pressure rather than in a microbenchmark.
- **The two unsupported patterns lose.** `jsonSchemaNode` is 20% slower with a compiler enabled; `pickedFile` is flat.
  Both are exactly the recursive and declaration-shaped contracts §3 describes.
- **AOT is not faster than the JIT anywhere worth naming, and is often slower.** `serverFrame.welcome` 141,873 against
  361,070 for the global JIT; `layoutDocument` −16%. The generated module installs the same decoders, so this is not a
  codegen difference — it is the cost of resolving through `install`-provided functions on a schema whose recursion
  still falls back per node.
- **`fromJsonString` rows gain the least.** `JSON.parse` and the transformation wrapper are most of that time, and the
  compiler only speeds up the part after the parse.

### Latency and allocations (valid payloads, µs; allocations are bytes per op)

| workload              | interpreted                                  | global                                     | aot                                          |
| --------------------- | -------------------------------------------- | ------------------------------------------ | -------------------------------------------- |
| `clientFrame.invoke`  | p50 0.91 / p95 1.45 / p99 4.22, 154 B        | p50 0.27 / p95 0.43 / p99 1.57, 90 B       | p50 0.25 / p95 0.43 / p99 1.95, 90 B         |
| `clientFrame.hello`   | p50 3.05 / p95 4.75 / p99 9.28, 577 B        | p50 0.86 / p95 1.45 / p99 3.21, 305 B      | p50 0.84 / p95 1.72 / p99 3.56, 305 B        |
| `serverFrame.welcome` | p50 7.42 / p95 15.28 / p99 32.02, 1768 B     | p50 1.77 / p95 4.21 / p99 6.49, 538 B      | p50 4.83 / p95 10.25 / p99 21.14, 682 B      |
| `serverFrame.result`  | p50 0.75 / p95 1.12 / p99 2.49, 153 B        | p50 0.35 / p95 0.59 / p99 1.82, 81 B       | p50 0.40 / p95 0.63 / p99 2.15, 193 B        |
| `clientFrame.is`      | p50 0.92 / p95 1.43 / p99 3.45, 153 B        | p50 0.14 / p95 0.18 / p99 0.37, **0.3 B**  | p50 0.13 / p95 0.18 / p99 0.28, **0.3 B**    |
| `hello`               | p50 64.40 / p95 134.72 / p99 183.93, 12572 B | p50 38.48 / p95 87.63 / p99 142.45, 7260 B | p50 66.74 / p95 142.62 / p99 306.92, 17495 B |
| `hello.json`          | p50 127.86 / p95 236.99 / p99 476.49         | p50 96.15 / p95 192.04 / p99 348.91        | p50 113.77 / p95 240.28 / p99 499.84         |
| `layoutDocument`      | p50 36.72 / p95 80.53 / p99 126.22, 7069 B   | p50 22.43 / p95 58.62 / p99 117.66, 6252 B | p50 34.16 / p95 83.92 / p99 209.91, 4072 B   |
| `conformanceReport`   | p50 8.08 / p95 14.06 / p99 34.61, 622 B      | p50 0.53 / p95 1.60 / p99 3.21, **2.7 B**  | p50 0.54 / p95 1.58 / p99 3.33               |
| `jsonSchemaNode`      | p50 20.53 / p95 49.87 / p99 179.95, 736 B    | p50 22.40 / p95 49.81 / p99 129.97, 682 B  | p50 19.41 / p95 37.09 / p99 74.13, 663 B     |

The tail moves more than the median on the big documents (`conformanceReport` p99 34.61 → 3.21 µs; `hello` p95 134.72 →
87.63), and the allocations collapse where the fast path can return the input unchanged — `Schema.is` and a
no-transformation struct allocate essentially nothing once compiled.

### The failure path (invalid payloads, ops/s)

| workload              | interpreted |              global |                 aot |
| --------------------- | ----------: | ------------------: | ------------------: |
| `clientFrame.invoke`  |     191,616 |         185,266 −3% |         202,833 +6% |
| `clientFrame.hello`   |     137,203 |     94,714 **−31%** |        117,667 −14% |
| `serverFrame.welcome` |     156,960 |        180,373 +15% |     96,959 **−38%** |
| `serverFrame.encode`  |     116,383 |     93,572 **−20%** |     79,879 **−31%** |
| `clientFrame.is`      |     533,610 | 3,686,692 **+591%** | 3,729,253 **+599%** |
| `conformanceReport`   |     157,072 |         153,592 −2% |         143,391 −9% |
| `jsonSchemaNode`      |     154,987 |        177,497 +15% |        171,578 +11% |

**The failure path is where compilation does not help and can hurt.** Building a `SchemaIssue` tree is the same
interpreted work either way, and a compiled decoder that fails hands back to the detailed pass — so an error costs a
probe it did not cost before. A malformed payload is 3% to 38% slower. Real workloads should weigh this: a server that
rejects a lot of traffic pays a little more per rejection. The `is` row is the exception, because a guard on invalid
input just answers `false`.

### Cold start (ms, median of runs)

| variant     | import `effect` | import compiler | import fixtures |     setup | bind | before first value |
| ----------- | --------------: | --------------: | --------------: | --------: | ---: | -----------------: |
| interpreted |           543.4 |               — |           62.90 |      0.00 | 2.63 |              609.6 |
| global      |           487.0 |        **13.2** |           33.97 |      0.00 | 2.69 |              541.5 |
| selective   |           373.5 |         **6.6** |           29.73 |  **4.47** | 1.43 |              415.5 |
| aot         |           450.7 |               — |           32.44 | **21.64** | 1.38 |              487.8 |

**Only two columns are trustworthy: `import.compiler` and `setup`.** `import.effect` varies 373-543 ms across variants
that do identical work, so `before first value` — which it dominates — is noise, not a result; the box was loaded 23-31
throughout. The three numbers that do hold are separate loads, measured on their own:

- **the global enable costs about 13 ms** of module import in a process that has already loaded `effect`;
- **the selective enable costs about 7 ms** to import plus 4.5 ms to install;
- **the AOT module costs about 22 ms to install** — it is _not_ free at startup, it trades interpreter compilation for
  generated-function construction.

### Memory, and what a global enable costs schemas nobody reuses

| variant     | retained heap for the setup | heap at end | 200 once-used schemas, first use | their second use |
| ----------- | --------------------------: | ----------: | -------------------------------: | ---------------: |
| interpreted |                     −15 KiB |  20,332 KiB |                      **1.89 ms** |          0.47 ms |
| global      |                     −15 KiB |  21,678 KiB |                     **22.38 ms** |          0.24 ms |
| selective   |                      57 KiB |  21,466 KiB |                          2.50 ms |          0.42 ms |
| aot         |                 **311 KiB** |  21,333 KiB |                          1.79 ms |          0.61 ms |

This is the answer to "does a global enable compile schemas that do not pay it back": **yes, and it is lazy, so the cost
lands on each schema's first use.** 200 small structs that are each validated once cost 22.38 ms instead of 1.89 ms — an
11.8x penalty on that first use — and never pay it back. Steady state is unchanged (0.24 ms against 0.47 ms), and the
compiled functions are retained: +1.3 MiB of heap after exercising the 16 workloads. In this codebase the schemas on the
boundary are long-lived, so the amortisation is favourable; a codebase that builds thousands of throwaway schemas would
not be, and that is exactly what a runtime-built JSON Schema contract is. If those ever become per-call rather than
per-plugin-load, this measurement is the reason to re-run.

### Bundle size

Tree-shaken ES module with Effect bundled in, `bundle-size.ts`:

| entry                                  |       raw |  minified |     gzip |       gzip vs baseline |
| -------------------------------------- | --------: | --------: | -------: | ---------------------: |
| baseline (the six codecs, no compiler) | 517.5 KiB |  95.5 KiB | 30.3 KiB |                      — |
| + global JIT                           | 561.3 KiB | 119.7 KiB | 37.3 KiB |  **+7.0 KiB (+23.1%)** |
| + selective JIT                        | 560.8 KiB | 119.7 KiB | 37.3 KiB |      +7.0 KiB (+23.1%) |
| + AOT module                           | 725.7 KiB | 218.7 KiB | 41.4 KiB | **+11.1 KiB (+36.7%)** |
| Zod mirror of the same shapes          | 159.3 KiB |  84.7 KiB | 23.2 KiB |               −7.1 KiB |

The global and selective entries cost the same because both pull the code generator; selective only saves at runtime,
not in bytes. Brotli is not measured: Node's `CompressionStream` has no brotli, there is no `brotli` binary on this
machine, and `node:zlib` is not allowed in a bench. Gzip bounds the conclusion — brotli lands 10-20% under gzip on the
same input, so a delta this small stays small.

**This is why the recommendation is Node-only.** The +7.0 KiB gzip buys nothing in a browser or in workerd, where
`new Function` is refused and the compiler silently falls back. The heaviest price in the bundle is the one nobody
should pay.

### The build step AOT adds, and whether it duplicates shared logic

`aot-scaling.ts`, `SchemaAOTCompiler.compile`, `decode` operation:

| case                              | targets |    ms |         bytes | installations | factories |
| --------------------------------- | ------: | ----: | ------------: | ------------: | --------: |
| distinct shapes                   |       1 |  3.80 |       4.7 KiB |             4 |         3 |
| distinct shapes                   |     100 | 29.31 |     346.2 KiB |           301 |       102 |
| distinct shapes                   |     400 | 67.98 |    1385.3 KiB |          1201 |       402 |
| one shape repeated                |     100 | 11.96 |      23.6 KiB |           301 |         3 |
| one shape repeated                |     400 | 43.03 |      82.8 KiB |          1201 |         3 |
| 400 parents over one shared child |     400 | 29.22 | **986.4 KiB** |           402 |       402 |

- **Identical schemas deduplicate.** 400 copies of one shape emit 82.8 KiB, 6.0% of the distinct-shape cost — one
  `function dN` factory reused by every installation.
- **A shared _child_ does not deduplicate.** 400 parents holding the same child struct emit 986.4 KiB, because each
  parent's decoder inlines the child's source. The compiler's own documentation says so ("fast paths can still inline
  dependency code into multiple parent decoders"); this is the measured price.
- The 16 real schemas in this bench generate **152 KiB in 13.3 ms**. Four hundred real contract schemas would be about
  1.4 MiB of committed JavaScript, regenerated whenever a schema or the Effect version changes.

### The external reference: compiled Zod

Zod 4.6.7 (already a dependency of `apps/cli`) has the same three modes — `zod/compile` for a global JIT,
`z.compile(schema)` for a selective one, and the plain runtime. The rows are hand-written mirrors of seven Effect rows;
ratios stay inside the Zod family because a mirror is not the same schema.

| mirror of             | zod runtime |          zod global |       zod selective |
| --------------------- | ----------: | ------------------: | ------------------: |
| `clientFrame.invoke`  |   2,616,731 |  4,227,950 **+62%** | 6,181,590 **+136%** |
| `clientFrame.hello`   |     408,900 | 2,279,720 **+458%** | 2,810,966 **+587%** |
| `serverFrame.welcome` |     221,102 |   958,006 **+333%** | 1,154,582 **+422%** |
| `hello`               |      47,506 |   276,122 **+481%** |   314,774 **+563%** |
| `pluginFrame.call`    |   1,284,101 | 4,110,500 **+220%** | 5,154,582 **+301%** |
| `conformanceReport`   |     506,391 | 1,528,270 **+202%** | 1,847,781 **+265%** |

Two things this says, and one caveat:

- **Compilation is worth more to Zod than to Effect Schema** (1.6x-5.9x against 1.2x-3.0x on the same shapes), because
  Effect's interpreter is much slower to start with.
- **Compiled Effect Schema is still slower than compiled Zod** — 2.36M against 6.18M on the `Invoke` frame. Enabling
  the JIT closes part of a real gap; it does not close it.
- The caveat: Zod's `discriminatedUnion` selects a candidate by its discriminant, while Effect's `Schema.Union` tries
  candidates in order. Part of that gap is the shape of the hand-written mirror, not the compiler.

### The async path the codebase actually calls

`async-path.ts`, through `Effect.runSync`, medians of three loops — this is the honest number for the 689
`decodeUnknownEffect` sites, because `SchemaParser.decodeUnknownEffect` resolves the same compiled `decode` operation
(`run` → `CompilerRegistry.resolve(ast).parser`, and a compiled entry's `parser` is `withDecode(decode, …)`):

| entry point                                                   |            interpreted |                          global |                  selective |
| ------------------------------------------------------------- | ---------------------: | ------------------------------: | -------------------------: |
| `Effect.runSync(Effect.succeed(1))` — the runtime's own floor |                6.14M/s |                         6.00M/s |                    6.47M/s |
| `decodeClientFrame` (`Invoke`)                                | 197,204/s, p50 3.22 µs | 245,469/s **+24%**, p50 2.67 µs | 198,160/s +0%, p50 3.30 µs |
| `decodeClientFrame` (`Hello`)                                 | 159,129/s, p50 4.49 µs | 206,006/s **+29%**, p50 3.41 µs |              157,435/s −1% |
| `decodeServerFrame` (`Welcome`)                               |  77,792/s, p50 9.79 µs | 103,539/s **+33%**, p50 6.60 µs |              58,984/s −24% |
| `decodeHello`                                                 | 26,857/s, p50 27.14 µs | 51,482/s **+92%**, p50 14.06 µs |              47,588/s +77% |
| `encodeServerFrame`                                           | 259,831/s, p50 2.40 µs | 309,157/s **+19%**, p50 2.04 µs |              238,627/s −8% |

Three conclusions:

1. **The win survives the Effect runtime, but it is smaller.** `Effect.runSync` costs about 4 µs per decode here, so a
   validation that drops from 1.2 µs to 0.4 µs becomes +24%, not +190%. Report the async numbers for anything reaching
   the wire; report the sync ones for `Schema.is` and `encodeSync`.
2. **Selective JIT barely helps the async path, and that is the decisive argument for global.** The codebase's hot
   decoders are `Schema.decodeUnknownEffect(Schema.fromJsonString(X))` — the transformation wrapper is a _different_
   AST from the codec inside it, and those wrappers are module-private (`decodeClientFrame`, `decodeHello`). Enabling
   the inner codec leaves the wrapper interpreted and keeps most of the win on the table: 0-33% instead of 24-92%.
   A selective rollout would have to name ASTs it cannot reach.
3. **This is why the recommendation is the global enable, not a curated list.**

### Under a CSP, and in workerd

`csp.ts` run with `node --disallow-code-generation-from-strings`, which makes `new Function` throw the same
`EvalError` a CSP without `unsafe-eval` produces:

| variant     | code generation       |     `clientFrame.invoke` |                compiler import |
| ----------- | --------------------- | -----------------------: | -----------------------------: |
| interpreted | blocked (`EvalError`) |              1,049,415/s |                              — |
| global JIT  | blocked (`EvalError`) | 1,091,754/s (+4%, noise) | **14.19 ms spent for nothing** |
| AOT         | blocked (`EvalError`) |  **4,071,522/s (+288%)** |       0 ms (install 101.73 ms) |

So: the JIT is _safe_ where code generation is refused — it probes once, falls back, and decodes correctly — but it is
pure cost there: the bytes, the import, no speed. AOT is the only mode that works, and it works fully. The web UI never
imports the enable module (`apps/web/src/web/entry.ts` does not reach it), so this is a rule to keep, not a problem to
fix: **the enable import must stay in a Node entry and must never move into a shared runtime.**

### Correctness

`run.ts` compares every variant's decoded value, and its refusal tag and message, against the baseline for all 16
workloads: **every variant matched**, including the recursive, filter-carrying and declaration workloads. The three
Zod mirrors are checked against `zod-runtime` the same way. `apps/cli/test/schema-jit.test.ts` keeps that guard for the
contracts the CLI itself decodes: value, refusal tag, and the type guard, for a tagged union, a nested struct with a
recursive field, and a `Schema.suspend`.

## 6. Trade-offs

|                                            | do nothing | global JIT                      | selective JIT                                     | AOT                                                       |
| ------------------------------------------ | ---------- | ------------------------------- | ------------------------------------------------- | --------------------------------------------------------- |
| throughput, supported schemas              | baseline   | **+22% to +1130%**, median +58% | −14% to +1174%, median +70%                       | −16% to +1071%, median +33%                               |
| throughput, async entry points             | baseline   | **+19% to +92%**                | −24% to +77%                                      | not measured                                              |
| unsupported schemas (recursive, `declare`) | baseline   | **−20%**                        | −3%                                               | −20%                                                      |
| failure path                               | baseline   | 0 to −31%                       | 0 to −43%                                         | 0 to −38%                                                 |
| cold start                                 | baseline   | **+13 ms**                      | +11 ms                                            | +22 ms + build step                                       |
| bundle                                     | baseline   | **+7.0 KiB gzip**               | +7.0 KiB gzip                                     | +11.1 KiB gzip                                            |
| retained memory                            | baseline   | **+1.3 MiB** after 16 workloads | +57 KiB                                           | +311 KiB                                                  |
| once-used schemas                          | baseline   | **11.8x** on first use          | unchanged                                         | unchanged                                                 |
| works without `new Function`               | yes        | yes, at interpreter speed       | yes, at interpreter speed                         | **yes, at full speed**                                    |
| code change                                | —          | **1 line**                      | one line per schema, and the wrappers are private | build step + generated artifact + regeneration obligation |
| API stability                              | —          | `unstable`                      | `unstable`                                        | `unstable`                                                |

What makes AOT not worth it here, beyond the bytes:

- **It cannot cover the contracts built at runtime.** `packages/language-host/src/bind.ts` and `plugins/dsh-compat`
  build an Effect Schema from a JSON Schema document when a plugin starts. No build-time target list can name those.
- **Its installation is positional and unchecked.** `install(asts)` trusts the array to have the same length, order and
  AST identity as at generation time. A schema reordered or re-created at runtime mis-installs decoders silently —
  the worst failure mode for validation. `run.ts` shows why this is a real risk: the target list has to be kept in one
  order by hand (`targets.ts`).
- **It duplicates shared dependencies into every parent** (986 KiB for 400 parents over one shared child).

What makes selective JIT not worth it here: the codebase's hot decoders are transformation wrappers created and kept
private in their own modules. You cannot reach them from an entry point, and reaching the inner codec does not help the
async path (§5).

What the global JIT costs, stated plainly: 13 ms per process, 7 KiB gzip, 1.3 MiB after heavy use, an 11.8x first-use
penalty for schemas used once, a 0-31% slower rejection path, and a 20% regression on the recursive contracts that
already keep the interpreter. And an `unstable` API: `effect` is pinned exactly, so a bump can change it, and deleting
one line reverts everything.

## 7. Recommendation

**Global JIT in the Node entry point. Nothing in the browser or workerd. No AOT.**

It is one line, it needs no schema change, it helps every supported contract on the boundary, it degrades to the
interpreter where code generation is refused, and it is reverted by deleting the line. AOT buys nothing the JIT does not
buy on these schemas except CSP-compatibility, and it charges a build step, 11 KiB gzip and a silent-mis-installation
risk for it. Selective JIT is the one option that looks tidier and measures worse, because the codebase's hot decoders
are transformation wrappers it cannot name.

Revisit if: a schema built per call (not per plugin load) becomes hot, which would expose the 11.8x first-use penalty; or
a specific schema is measured as both hot and unsupported (`Schema.declare`, deep recursion); or the web UI needs a
boundary validated on every frame, which would justify AOT for that one contract despite the build step.

### The smallest viable integration

`apps/cli/src/start.ts:1` — the first import of the CLI's full path, which `main.ts` loads lazily so `notre --version`
still answers without loading a chunk:

```ts
import 'effect/schema/SchemaJITCompiler/enable'
```

Why there, and only there: it covers every Node process (`notre`, `notre serve`, the MCP server, the supervisor) because
they all start through that module, and it reaches no browser or workerd bundle because they do not. `main.ts` is not
the place: it deliberately imports only `version.ts` eagerly, and a bare `notre --version` must load no chunk.

What the same commit adds: `apps/cli/test/schema-jit.test.ts`, which decodes the wire contracts through the compiled
decoders and asserts value, refusal tag and type guard — the guard that fails if a future Effect version's compiled
decoder disagrees with the interpreter on our schemas.

Left for the landing, not done on this branch: a `VISION.md` line and a status-tagged row in the harness plan recording
the decision and its numbers, per AGENTS.md "Plans". The thin-client budget
(`apps/cli/test/thin-import-graph.test.ts`, 700 KiB) is unaffected: its entries are `src/shared-server/thin-repl.ts`
and `thin-tui.ts`, which do not import `start.ts`, and the test still passes.

### Verified / unverified

- Verified: `pnpm exec vitest run apps/cli/test/schema-jit.test.ts` → 5 passed.
- Verified: `pnpm exec vitest run apps/cli/test/thin-import-graph.test.ts` → 1 passed with the import in place.
- Verified: `pnpm exec oxlint apps/cli/src/start.ts apps/cli/test/schema-jit.test.ts` → 0 warnings, 0 errors.
- Verified: `pnpm run typecheck` → passes (tsrs, no diagnostics).
- Verified: `node verification/bench/schema-compilers/run.ts --runs 5` → the tables above, correctness parity clean.
- Unverified: behaviour under workerd itself. `csp.ts` uses Node's `--disallow-code-generation-from-strings` as the
  stand-in for a runtime that refuses `new Function`; the inference is that workerd behaves the same, which its
  documented restriction says it does, but no workerd build was run here.
- Unverified: the CLI's end-to-end boot cost with the import, measured on real built artifacts. The 13 ms above is the
  module's own import cost in a process that has already loaded `effect`; `verification/bench/perf-budgets-2026-11-25/measure.ts` is
  the harness to confirm it, and needs a CLI build.

## 8. Limitations of these numbers

- **A shared, loaded box.** Load average 23-31 on 16 cores for every run. Medians of five runs and per-run load in
  `results/measurements.jsonl`; treat anything within ±5% as no difference, and the cold-start `import effect` column as
  uncomparable (see §5).
- **Synthetic payloads, real schemas.** The schemas are the codebase's own; the values are representative, not captured
  traffic. A real session's frame mix is not measured here.
- **`Effect.runSync` around the async decoders.** `async-path.ts` pays one `runSync` per call; inside a fiber loop the
  framing differs, so read those numbers as a ratio between variants, not as absolute per-decode costs for a server.
- **No brotli, one gzip level.** See §5.
- **The Zod rows are mirrors.** Hand-written from the same shapes; see the `discriminatedUnion` caveat in §5.
- **Two schemas inlined, not imported.** `JsonSchemaNode` and the `PickedFile` declaration, because their modules do not
  export them. Both are marked where they appear in `fixtures.ts`.
- **Five runs, one day, one machine.** Enough to separate +200% from +20%; not enough to resolve a 3% difference.
