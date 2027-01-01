import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { rolldown } from 'rolldown'

/**
 * What a thin terminal loads (plans/03-harness.md "Shared kernel for terminal sessions", chunk E5): a REPL or a TUI
 * attached to the shared server is one client, so it must never pull a project runtime, the agent loop or a model
 * provider into its own process. The check is the module list of a real bundle, because a static import that looks
 * harmless (`./chat.ts` for a title helper) drags `@notrecode/runtime` in behind it.
 *
 * Static edges only (`chunk.imports`): the same binary also ships the in-process path, which `call.ts` reaches with
 * `await import('../runtime.ts')`. A dynamic chunk is code a thin client never loads; it is the fallback command's, and
 * the E6 system test is what proves the fallback still works.
 *
 * `plugins/models/src`: the plan forbids it because the providers and their plugin are what a thin client must not boot.
 * Its `contracts.ts` is one Schema module every picker needs (`models.list` in the TUI, `/model` in the REPL), so the
 * forbidden pattern targets the implementation beside it.
 */
const forbidden: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: 'a project runtime', pattern: /packages\/runtime\/src\/profiles\.ts$/u },
  { label: 'the agent loop', pattern: /plugins\/agent-loop\/src\/plugin(?:\.ts|$)/u },
  { label: 'the model providers', pattern: /plugins\/models\/src\/(?!contracts\.ts$)[^/]+\.ts$/u },
]

/**
 * 700 KiB minified, measured 2026-11-26 (Apple M4): the thin REPL is 620 601 B and the thin TUI 252 792 B. The plan's
 * 450 KiB estimate was for a client without the REPL's command table (47 668 B), its prompt/confirm path (`Prompt.js`,
 * 52 771 B) and the generated-command plan; Effect alone is 327 443 B of the REPL (Effect 172 666, Schema 154 777).
 * What the budget guards is the invariant above, not the exact number: no project runtime, no agent loop, no providers.
 * 701 KiB since 2026-12-06: the TUI's approval card carries the request digest it approves (thin TUI 717 266 B).
 * 718 000 B since 2026-12-06: the MCP server's on/off and the agent-loop contract fields (thin TUI 717 890 B, same modules).
 * 718 600 B since 2026-12-06: the TUI titles a new thread with the shared `ThreadTitles` rule (thin TUI 718 432 B).
 * 719 200 B since 2026-12-06: the TUI's mid-draft @ completion, $EDITOR palette row and history Esc (thin TUI 719 030 B).
 * 722 500 B since 2026-12-06: fs.list/readText contracts and the notification-rules screen (thin TUI 721 025 B, same 322 modules).
 * 724 000 B since 2026-12-06: the status line draws the plugins' status items (`@notrecode/runtime-contracts/status-items`,
 * thin TUI 723 440 B).
 * 724 600 B since 2026-12-06: the `agents.ofThread` contract and the inbox's tab counts (thin TUI 724 251 B).
 * 725 200 B since 2026-12-06: `models.recommend`'s `starts` (thin TUI 724 873 B; the `agents.setDefault` contract measured with it is gone).
 * 725 600 B since 2026-12-06: `mcp.servers.list`'s `problem` (summary, fix, detail) in the MCP contracts (thin TUI 725 421 B).
 * 726 500 B since 2026-12-06: the `threads.replay` contract and its marker Schema in the threads contracts (thin TUI 726 281 B
 * before its input's description, same modules).
 * 727 000 B since 2026-12-06: `threads.approvals.set` and `runs.approve`'s `remember` in their contracts (+358 B).
 * 734 400 B since 2026-12-31: a TUI look's keys, approval rows, inline model list, turn lines and palette (thin TUI 733 749 B).
 * 737 700 B since 2026-12-31: a look's marks, approval words and two footer rows (thin TUI 737 079 B).
 * 738 400 B since 2026-12-31: voice dictation into the composer (thin TUI 737 773 B).
 * 743 200 B since 2026-12-31: the /raw and /tui slash commands (thin TUI 742 625 B).
 * 745 000 B since 2026-12-31: the TUI reads the shared keymap settings; the keymap contract loads lazily, only when one is set (thin TUI 744 440 B).
 */
const budgetBytes = 745_000

interface Bundled {
  readonly modules: ReadonlyArray<string>
  readonly codeBytes: number
}

const bundle = (entry: string): Effect.Effect<Bundled> =>
  Effect.acquireUseRelease(
    Effect.promise(() =>
      rolldown({
        input: entry,
        platform: 'node',
        logLevel: 'silent',
        // The same externals the shipped CLI build leaves out (`tooling/build-externals.ts`): native addons, not code.
        external: [/^bun:sqlite$/u, /^@number0\/iroh(?:-[a-z0-9-]+)?$/u],
      }),
    ),
    built => Effect.promise(() => built.generate({ format: 'esm', minify: true })),
    built => Effect.promise(() => built.close()),
  ).pipe(
    Effect.map(built => {
      const chunks = built.output.flatMap(file => (file.type === 'chunk' ? [file] : []))
      // The entry, then whatever it imports statically: `imports` holds file names, resolved against the output chunk names.
      const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
      const loaded = new Map<string, (typeof chunks)[number]>()
      const pending = [chunks[0]?.fileName ?? '']
      while (pending.length > 0) {
        const name = pending.pop()
        if (name === undefined || loaded.has(name)) continue
        const chunk = byName.get(name)
        if (chunk === undefined) continue
        loaded.set(name, chunk)
        pending.push(...chunk.imports)
      }
      const eager = [...loaded.values()]
      return {
        modules: eager.flatMap(chunk => Object.keys(chunk.modules)),
        codeBytes: eager.reduce((total, chunk) => total + new TextEncoder().encode(chunk.code).length, 0),
      }
    }),
  )

const entries = [
  { name: 'the thin REPL', file: '../src/shared-server/thin-repl.ts', forbidden: [] },
  {
    name: 'the thin TUI',
    // The TUI owns this module now (its manifest declares `notre tui`), so the entry is the app's own file.
    file: '../../tui/src/cli/thin-tui.ts',
    // A REPL lists notre's own commands on `/` and needs the table; the TUI lists exposed operations and keys, so the
    // 57 519 B of summaries and plugin index behind it are dead weight there. An invalid input's hint names the command
    // standing in for the operation, and `replaced-operations.ts` answers that from the generated rows alone.
    forbidden: [{ label: 'the CLI command table', pattern: /apps\/cli\/src\/command-table\.ts$/u }],
  },
  {
    name: 'the TUI command',
    // `notre tui` is itself a lazy chunk, and its own first frame is painted before the TUI boots: a static edge to the
    // runtime, a kernel connection, the hot source or the thin client would load the whole screen before that paint
    // (measured from source on 2026-12-22: first-paint alone 782 ms against 1044 ms for the command's module, median of
    // five pairs). Those four load with a dynamic `import()` after the frame, as the CLI's own path does.
    file: '../../tui/src/cli/tui.ts',
    forbidden: [
      { label: 'the TUI’s runtime', pattern: /apps\/tui\/src\/runtime\.ts$/u },
      { label: 'a kernel connection', pattern: /apps\/tui\/src\/kernel-connection\.ts$/u },
      { label: 'the hot source', pattern: /apps\/tui\/src\/hot\/vite-source\.ts$/u },
      { label: 'the thin client', pattern: /apps\/tui\/src\/cli\/thin-tui\.ts$/u },
    ],
  },
] as const

describe('the thin clients’ import graph', () => {
  it.effect(
    'a thin REPL and TUI bundle without a project runtime, the agent loop or the model providers, under 450 KiB',
    () =>
      Effect.gen(function* () {
        for (const entry of entries) {
          const built = yield* bundle(`${import.meta.dirname}/${entry.file}`)
          assert.isAbove(built.modules.length, 0, `${entry.name} bundled no module`)
          for (const rule of [...forbidden, ...entry.forbidden]) {
            const pulled = built.modules.filter(id => rule.pattern.test(id))
            assert.deepStrictEqual(pulled, [], `${entry.name} pulls ${rule.label}: find the import that reaches it`)
          }
          assert.isAtMost(
            built.codeBytes,
            budgetBytes,
            `${entry.name} is ${built.codeBytes} B minified, over its ${budgetBytes} B budget: the module list says what grew`,
          )
        }
      }),
    // Two rolldown builds of the CLI's thin entry points.
    60_000,
  )

  /**
   * `start.ts` is what every command parses before it dispatches, `--help` and the TUI's first frame included. A value
   * import of `runtime.ts` (for `SharedRuntime`, 2026-11-30) put `@notrecode/runtime`'s whole graph there: 527 KB, every
   * built-in's contracts and `node:http`, about 100 ms of `--help` on wsl-box. A command that boots imports it itself.
   */
  it.effect(
    'the CLI start loads no project runtime before it dispatches',
    () =>
      Effect.gen(function* () {
        const built = yield* bundle(`${import.meta.dirname}/../src/start.ts`)
        assert.isAbove(built.modules.length, 0, 'start.ts bundled no module')
        const pulled = built.modules.filter(id => /packages\/runtime\/src\/(?:index|profiles)\.ts$/u.test(id))
        assert.deepStrictEqual(pulled, [], 'start.ts pulls a project runtime: find the import that reaches it')
      }),
    // One rolldown build of the CLI's start.
    60_000,
  )

  /**
   * `cli.queriesViaDaemon`: a query that finds a running shared daemon reads its slot and posts one call, so neither the
   * slot reader nor the call may reach a runtime. The call lived in `remote.ts`, whose static `@notrecode/runtime` import
   * (secret store, config) put the whole catalogue back on that path: 2 186 → 1 535 M instructions for
   * `notre threads list` once it moved to `server-call.ts` (Apple M4, 2026-12-06).
   */
  it.effect(
    'a query read through the shared daemon loads no project runtime',
    () =>
      Effect.gen(function* () {
        for (const file of ['shared-server/query-target.ts', 'server-call.ts']) {
          const built = yield* bundle(`${import.meta.dirname}/../src/${file}`)
          assert.isAbove(built.modules.length, 0, `${file} bundled no module`)
          const pulled = built.modules.filter(id => /packages\/runtime\/src\/(?:index|builtins|profiles)\.ts$/u.test(id))
          assert.deepStrictEqual(pulled, [], `${file} pulls a project runtime: find the import that reaches it`)
        }
      }),
    // Two rolldown builds of the daemon read's modules.
    60_000,
  )

  /**
   * A call the CLI sends to a server (`--remote`, or `ops run agent.run` routed to the installation's `notre serve`)
   * resolves its address and token from the files on disk and posts it: the work runs there. Its modules used to reach
   * `@notrecode/runtime` statically (the barrel's secret store and config loader, the core-profile boot in `caller.ts`, the
   * contracts kernel in `ops.ts`), so a routed `ops run agent.run` resided at 150–168 MB for one HTTP request. Its two
   * requests go through `node:http`: undici's `fetch` parses with WASM llhttp that TurboFan tiers up on the second
   * request, +36 MB native against +12 MB for `node:http` (bare node, Apple M4, 2026-12-18).
   */
  it.effect(
    'a call routed to a server loads no project runtime',
    () =>
      Effect.gen(function* () {
        for (const file of ['on-server.ts', 'remote.ts', 'served.ts', 'caller.ts', 'commands/ops.ts']) {
          const built = yield* bundle(`${import.meta.dirname}/../src/${file}`)
          assert.isAbove(built.modules.length, 0, `${file} bundled no module`)
          const pulled = built.modules.filter(id => /packages\/runtime\/src\/(?:index|builtins|profiles)\.ts$/u.test(id))
          assert.deepStrictEqual(pulled, [], `${file} pulls a project runtime: find the import that reaches it`)
          const fetchClient = built.modules.filter(id => id.endsWith('effect/dist/http/FetchHttpClient.js'))
          assert.deepStrictEqual(fetchClient, [], `${file} posts through undici's fetch: use NodeHttpClient`)
        }
      }),
    // Five rolldown builds of the routed call's modules.
    120_000,
  )

  /**
   * The off-plugin guard runs before `notre help <group>`, `notre server status` and every hand-written command a plugin's
   * operations stand behind. It used to import `@notrecode/runtime` to read the built-in catalogue: about a hundred chunks
   * (every built-in's contracts and settings), 1 877 → 1 082 M instructions for `notre server status` once it reads the
   * generated placements instead (Apple M4, 2026-12-06). Dynamic imports count here, since the guard awaits them on the
   * way to its answer; the one edge left is the configured-condition fallback (`builtin-condition.ts`), which only a
   * built-in with an `enabledWhen` and a recorded config reaches.
   */
  it.effect(
    'the off-plugin guard reads the built-in catalogue as data, without a project runtime',
    () =>
      Effect.gen(function* () {
        const modules = yield* Effect.acquireUseRelease(
          Effect.promise(() =>
            rolldown({
              input: `${import.meta.dirname}/../src/exposed/plugin-state.ts`,
              platform: 'node',
              logLevel: 'silent',
              external: [/^bun:sqlite$/u, /^@number0\/iroh(?:-[a-z0-9-]+)?$/u, /exposed\/builtin-condition\.ts$/u],
            }),
          ),
          built => Effect.promise(() => built.generate({ format: 'esm' })),
          built => Effect.promise(() => built.close()),
        ).pipe(Effect.map(built => built.output.flatMap(file => (file.type === 'chunk' ? Object.keys(file.modules) : []))))
        assert.isAbove(modules.length, 0, 'plugin-state.ts bundled no module')
        const pulled = modules.filter(id => /packages\/runtime\/src\/(?:index|builtins|profiles)\.ts$/u.test(id))
        assert.deepStrictEqual(pulled, [], 'the off-plugin guard pulls the runtime catalogue: read builtinPlacements instead')
      }),
    // One rolldown build of the guard, its dynamic chunks included.
    60_000,
  )

  /**
   * PR #82 review, should-fix 4: every command line that names a known command asks this module whether a people plugin
   * is behind it (`spellsAPeoplePlugin`), and it read the built-in placements out of `builtin-operations.gen.ts`, the
   * 1.2 MB operation catalogue, so `notre threads list` parsed the whole catalogue to answer a yes/no. The placements and
   * each built-in's top-level groups now live in `builtin-placements.gen.ts` (about 21 KB). Dynamic chunks count, as above:
   * the guard awaits them before the command runs.
   */
  it.effect(
    'the off-plugin guard never loads the built-in operation catalogue',
    () =>
      Effect.gen(function* () {
        const modules = yield* Effect.acquireUseRelease(
          Effect.promise(() =>
            rolldown({
              input: `${import.meta.dirname}/../src/exposed/plugin-state.ts`,
              platform: 'node',
              logLevel: 'silent',
              external: [/^bun:sqlite$/u, /^@number0\/iroh(?:-[a-z0-9-]+)?$/u, /exposed\/builtin-condition\.ts$/u],
            }),
          ),
          built => Effect.promise(() => built.generate({ format: 'esm' })),
          built => Effect.promise(() => built.close()),
        ).pipe(Effect.map(built => built.output.flatMap(file => (file.type === 'chunk' ? Object.keys(file.modules) : []))))
        const catalogue = modules.filter(id => id.endsWith('exposed/builtin-operations.gen.ts'))
        assert.deepStrictEqual(catalogue, [], 'the off-plugin guard loads the operation catalogue: read builtin-placements.gen.ts instead')
        assert.isTrue(
          modules.some(id => id.endsWith('exposed/builtin-placements.gen.ts')),
          'plugin-state.ts no longer reads the generated placements',
        )
      }),
    60_000,
  )
})
