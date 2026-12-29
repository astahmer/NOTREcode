import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type Plugin, rolldown } from 'rolldown'

/** The step our page is built with. A path, never a dependency: the SDK does not depend on the app. */
const pageStep = new URL('../../../apps/web/src/pure-contract-calls.ts', import.meta.url).href

/**
 * What a page that imports `@notrecode/sdk/client` downloads, minified and gzipped (README, "Browser bundle"). Measured
 * 2026-11-24: 188 522 B minified, 60 424 B gzip; it was 91 092 B gzip while the contracts reached the runs machine and
 * XState. The headroom is for ordinary growth: a jump means a server module or a state machine got into a contract.
 * Raised to 74 000 on 2026-12-02 at 73 034 B gzip (230 546 B minified), with no new module in the chunk: contract
 * fields and their descriptions grew it from 72 755 B (4f6816c60) — typed attempt records (79493fd86, +66), the
 * stranded-batch journal (bb0148f86, +57), `threads.fork`'s `requestId` (e81e3e648, +132), the `runs.elsewhere` probe
 * schedule (85a06973f, +24). The rest of the chunk is Effect's own Schema runtime, which pulls in its http, net and
 * BigDecimal modules; a shorter `requestId` pattern and `Schema.isGUID()` both measured larger.
 */
// 74 000 → 74 200 (2026-12-04): main measured 74 100 B gz on this Mac before the owner-only field (+11 B, 74 111); no new
// module entered the chunk.
// 74 200 → 74 620 (2026-12-04): main measured 74 519 B gz on this Mac with no new module in the chunk; the removals and
// contract fields that landed since the last raise grew it.
// 74 620 → 75 230 (2026-12-04): the transport client shares identical queries in flight and identical subscriptions
// (plans/work/web-load-and-fetch.md L3): main measured 74 519 B gz, this slice 75 132, on this Mac. No new module
// entered the chunk: the sharing code is the client's own.
// 75 230 → 75 320 (2026-12-04): a shared stream replays to a late subscriber only when asked (`StreamOptions.replay`):
// 75 132 → 75 223 B gz on this Mac.
// 75 320 → 75 650 (2026-12-05): effect 4.1.5 → 4.1.7 grew the chunk 75 223 → 75 547 B gz on this Mac with no new module
// in it: the growth is Effect's own Schema and runtime code, which the client cannot load later.
// 75 650 → 75 890 (2026-12-05): the memory, quota, tailscale and multiplayer line on main@origin 78fa1b61 (75 579 B gz on
// this Mac): presence's focus and visibility contracts (+187) and the runs answer's winning decision (+22), contract fields
// and descriptions with no new module in the chunk. The line measured 75 788 on this Mac, 75 708 on Linux (build-box).
// 75 890 → 75 950 (2026-12-05): owner round 28's five lines stacked and server.clients' threadTitles field measure
// 75 819 B gz on this Mac at the line's tip, with no new module in the chunk; the macOS lander reads ~30 B more.
// 75 950 → 76 250 (2026-12-05): the hooks/interrupt, MCP gateway, Policies/Workspaces and marketplace line measures
// 76 112 B gz on this Mac against main@origin tutotwmn's 75 858 (+254): the contracts the client decodes grew (who stopped
// a run, the Interrupted event, the catalog's signature and recommended fields); the macOS lander reads ~30 B more.
// 76 250 → 76 330 (2026-12-05): round 29's chrome and panels lines on top of it measure 76 202 B gz on this Mac against
// main@origin xpokwstu's 75 858 (contract fields the client decodes; no lazy split
// applies to them); the macOS lander reads ~30 B more, so the budget is ~100 B above its estimate.
// 76 330 → 76 520 (2026-12-06): main@origin 63677e1c already measures 76 398 here; owner rounds 35/36's contract fields 76 415.
// 76 520 → 77 040 (2026-12-06): main@origin ed324dff measures 76 936 B gz on this Mac against 76 415 at the last raise
// (63693670). No module entered the chunk but the 110 B first-message title (b3c853663); the rest is contract fields and
// descriptions the client decodes — the turn receipt (4effda953), threads.replay markers (35703864f), the MCP popover's
// problems (40e51305b), the model picker's account groups (5cca27867, be341e6ee, 5414f7b0f), agents.ofThread
// (3891275d8) — and TextKit's locale row clock (fa759c12a), a static on a class render.ts already pulls in. Contract
// Schemas cannot load later, so no lazy split applies; ~100 B headroom as before for the macOS lander.
// 77 040 → 77 240 (2026-12-06): the Share and presence line measures 77 127 B gz on this Mac (77 052 on the macOS lander)
// against main@origin 544f2ef5. No module entered the chunk: the growth is contract fields the client decodes — the
// per-thread approval policy and roles (members), an agent's presence state and who follows whom (presence), a remembered
// approval (runs) — which cannot load later.
// 78 100 → 78 300 (2026-12-10): agent.run's optional `message` and the `messageId` it answers — a wake posts its prompt
// under the turn claim, once nothing can refuse it — add one input field and one output field to the generated client.
// The lander measured 78 190 B gz on build-box against the 78 100 budget, with no module entering the chunk (messages.send
// already carries threads' message-part Schema, so nothing lazy applies); the macOS lander reads ~30 B more, so 78 300
// keeps ~80 B headroom.
// 79 800 → 80 150 (2026-12-16): the harness-checklist line on main@origin uomxynkz measures 80 072 B gz against 79 726 at
// the last raise. No module entered the chunk (kernel/idempotency-key already loads with ai-accounts' contract): the
// growth is contract fields the client decodes — runs.decideMany, agent.run/agent.steer's idempotency key, the account a
// run spends on its approval, the declared identity on accounts.add and its CLI flag description — which cannot load later.
// 80 150 → 80 600 (2026-12-17): the exposure-channel line adds descriptions and exposure entries to operations the client
// contract carries, measured 80 462 B gz on the lander against the 80 400 budget; the SDK client decodes those Schemas
// and no lazy split applies to its contract surface, so the budget keeps ~140 B headroom for the next line.
// 80 700 → 81 150 (2026-12-17): the sync-reads line measures 81 021 B gz on emi (Linux) against main@origin acf5c571
// under 80 700, with no new module in the chunk: runs.watch's threadId, threads.watch's limit and the operation stats'
// bytes-out fields with their descriptions (80 900), then the transport client's remembered answers (+121).
// 81 150 → 81 650 (2026-12-18): main@origin a788da62 measures 81 116 B gz on this Mac (the lander reads 81 248). The web
// sync engine's first slices add the transport client's own code, no new module in the chunk: sharing reads by a key with
// sorted object keys and letting a write name the reads it invalidates (+173), then reusing an answer within a read's
// `maxAge` (+105), 81 394 here. That code runs on every read the page makes, so no lazy split applies.
// 81 650 → 81 930 (2026-12-18): optimistic writes and `watch` in the transport client (web sync engine S1 overlays)
// measure 81 672 B gz on this Mac against 81 394 for the read cache under them (+278, after folding the overlay removal
// into one helper, -25), no new module in the chunk (PubSub already loads with SubscriptionRef). The lander reads ~130 B
// more than this Mac, so ~81 800 there. Every view's read runs this code, so no lazy split applies.
// 81 930 → 82 100 (2026-12-19): main 81 672 B gz on this Mac; catalog reads once per kernel generation 81 732 (+60);
// stream linger 81 897 (+165, trimmed from +253), ~82 030 on the lander. Linger deletes `kept-streams.ts` from the page and
// the Cancel and reopen a remounted tab sent for each of its streams; it runs in the shared feeds, so no lazy split applies.
// 82 100 → 82 200 (2026-12-19): main 82 089 B gz on this Mac; a thread's message pages read once and kept until that
// thread's events drop them (`keep` + `invalidate`) 82 138 (+49, trimmed from +193 by dropping the unused peek/keep
// methods). It ends the 1 513 `messages.list` calls / 693 MB in 5 min the live server measured; every view's read runs it.
// 82 400 → 82 200 (2026-12-19): the status-sync line's runs.watch `kinds` filter cost 44 B (82 220); it moved to
// `runs.watchLifecycle`, a server-side operation the client never bundles, and the client measures 82 176 B gz on this Mac.
// 82 200 → 82 300 (2026-12-19): the slow-ops line measures 82 209 B gz on this Mac against main@origin 3d6cea12's 82 176
// (+33), with the same 149 modules in the chunk: runs.list's `runIds` (one read for many child runs' states instead of a
// runs.get each) and threads' messages `extension` filter (threads.model through an index). Their descriptions were cut
// from +77; the fields themselves are contract Schemas the client decodes, so no lazy split applies.
// 82 300 → 82 400 (2026-12-20): the project bubbles' two operations (projects.setImage, drafts.append) add 44 B to the
// generated table. Every view's read runs it.
// 82 400 → 82 600 (2026-12-21): main@origin b3683c8a measures 82 518 B gz on cachyos, over 82 400 since threads.watch's
// revision cursor, threads.titles and runs' routing and archive fields landed; the megaland pass-3 fold on it measures
// 82 524 (+6) with the same modules in the chunk. They are contract Schemas the client decodes, so no lazy split applies.
// Kept at 82 600 (M65): the presence line (M11–M35: focus, following, presenting, agent faces, visibility, overview,
// here, typing) pushed it to 83 614 on cachyos. Presence and MCP now split their contracts by audience behind
// `"sideEffects": false` barrels, so the client bundles only the heartbeat, `tools.search` and `events.*`: 81 542.
// 82 600 → 83 100 (2026-12-21): main@origin 39096c8345 measures 82 959 B gz on emi (Linux) and 82 845 here, over 82 600
// since #66/#77/#79 and #86 added generated operation table rows (plugins.followRevert, threads.adopt, skills.diff,
// skills.history) and the skills pack's Repository contract type. No module entered the chunk: the client decodes those
// generated contract entries, so no lazy split applies.
// 83 100 → 83 200 (2026-12-21): inbox.markAllRead's new optional view field adds 25 B gz on the gate (83 125 on
// cachyos); contract field the client decodes, no new module in the chunk, ~75 B headroom as before.
// 83 200 → 84 400 (2026-12-22): effect 4.1.7 → 4.2.1 grows Effect's own runtime in the chunk by 1 078 B gz with the same
// modules (internal/effect.js +3 040 B minified, Context.js +1 916, equal.js +814): main bde3c1c6 is 83 131 B gz on the
// M4 and 84 209 with 4.2.1; the cachyos gate read 84 082 on an older main, over a first 84 000 budget. Main fits 83 200 on
// the Linux landers, so 4.2.1 there is at most ~84 280: ~120 B headroom.
// 84 400 → 84 600 (2026-12-25): the page's joined reads add 221 B gz: one client and one server frame, and where a call
// leaves from (the line itself is `transport/read-line`, which this client does not import). On the M4 main is 84 158 and
// this 84 379; the m1 gate read 84 468. No new module in the chunk, and the client decodes both frames, so no lazy split
// applies: ~130 B headroom.
// The host's zlib moves the result by 85 B for the same bundle: Node's own zlib gives more than the zlib 1.4 of Nix's Node.
// This is the published client, bundled without the step of our page: a page of somebody else carries the help texts.
const budgetGzipBytes = 84_600

// The same client built the way our page is (`pureContractCalls`): the help texts of operations and their fields stay on
// the server. Measured 73 713 B gz on 2026-12-27, with ~700 B of room for ordinary growth.
const pageBudgetGzipBytes = 74_400

const gzipBytes = (text: string) =>
  Effect.promise(() => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()).pipe(
    Effect.map(buffer => buffer.byteLength),
  )

const bundleClient = (plugins: ReadonlyArray<Plugin>) =>
  Effect.acquireUseRelease(
    Effect.promise(() =>
      rolldown({
        plugins: [...plugins],
        input: `${import.meta.dirname}/../src/remote.ts`,
        platform: 'browser',
        // A page entry can share its bundled Effect runtime with deferred chunks, without a separate initial façade.
        preserveEntrySignatures: 'allow-extension',
        resolve: { conditionNames: ['browser', 'import', 'module', 'default'] },
        logLevel: 'silent',
      }),
    ),
    bundle => Effect.promise(() => bundle.generate({ format: 'esm', minify: true })),
    bundle => Effect.promise(() => bundle.close()),
  )

describe('@notrecode/sdk/client browser bundle', () => {
  it.effect(
    'stays under its gzip budget, without XState',
    () =>
      Effect.gen(function* () {
        const built = yield* bundleClient([])
        const chunks = built.output.filter(file => file.type === 'chunk')
        const [chunk] = chunks.filter(file => file.isEntry)
        if (chunk === undefined) return assert.fail('the bundler emitted no entry')
        assert.deepStrictEqual(chunk.imports, [], 'the client is one initial chunk')
        assert.deepStrictEqual(
          Object.keys(chunk.modules).filter(id => /\/(toJsonSchemaDocument\.js|contract-documents\.ts|sha256\.ts)$/u.test(id)),
          [],
          'the contract compiler and its SHA-256 stay deferred',
        )
        const modules = chunks.flatMap(file => Object.keys(file.modules))
        assert.deepStrictEqual(
          modules.filter(id => id.includes('/node_modules/xstate/') || id.endsWith('/run-machine.ts')),
          [],
          'a contract imports the runs machine: import its Schemas from run-schemas.ts',
        )
        assert.deepStrictEqual(
          modules.filter(id => id.endsWith('/agent-loop/src/history.ts')),
          [],
          'a contract imports the code that builds the model messages: move the Schema it needs to a module of its own',
        )
        const gzip = yield* gzipBytes(chunk.code)
        assert.isAtMost(
          gzip,
          budgetGzipBytes,
          `the client is ${gzip} B gzip, over its ${budgetGzipBytes} B budget: find the module that got in among the chunk's modules before raising it`,
        )
      }),
    // A real rolldown build of the client and every contract it imports; ~1 s on an M-series laptop.
    15_000,
  )

  it.effect(
    'stays under its gzip budget as our page builds it, without the help texts',
    () =>
      Effect.gen(function* () {
        const { pureContractCalls }: { readonly pureContractCalls: () => Plugin } = yield* Effect.promise(() => import(/* @vite-ignore */ pageStep))
        const built = yield* bundleClient([pureContractCalls()])
        const chunk = built.output.find(file => file.type === 'chunk' && file.isEntry)
        if (chunk?.type !== 'chunk') return assert.fail('the bundler emitted no entry')
        const gzip = yield* gzipBytes(chunk.code)
        assert.isAtMost(
          gzip,
          pageBudgetGzipBytes,
          `the page's client is ${gzip} B gzip, over its ${pageBudgetGzipBytes} B budget: find what got in before raising it`,
        )
      }),
    15_000,
  )
})
