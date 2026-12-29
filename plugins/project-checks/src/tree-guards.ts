/**
 * Tests that compare what the plugins declare with a list somebody recorded: a registration, an operation, a flag, a
 * setting or a feature added without its row turns one red. A new test of this kind goes in this group, or in the one below.
 */
const guardedLists: ReadonlyArray<string> = [
  'apps/cli/test/cli-output-inventory.test.ts',
  // The command table alone. What the commands print (`contract.test.ts`, 35 recorded seconds) runs when a change reaches it.
  'apps/cli/test/command-table.test.ts',
  'apps/cli/test/exposed-flag-descriptions.test.ts',
  'apps/cli/test/operation-namespaces.test.ts',
  'apps/cli/test/ops-ids.test.ts',
  // The recorded settings and guards of the built-ins: a plugin's new setting reaches them through no import of its own (2026-12-25).
  'apps/cli/test/recorded-declarations.test.ts',
  'apps/web/test/slot-catalog.test.ts',
  // The list of tests that boot every built-in only shrinks: a row is a path, so no import edge reaches this file.
  'tooling/test-boot/test/whole-set.test.ts',
  // A kind a package declares but nothing registers is refused on every publish (2026-12-18: drop.received).
  'packages/runtime/test/notification-kinds-registered.test.ts',
  'packages/runtime/test/exposure-groups.test.ts',
  // The default agent's exact tool list: a plugin turned on by default adds a tool through no import of this test (2026-12-29).
  'plugins/agent-loop/test/default-tools.test.ts',
  'plugins/ui-kit/test/coverage.test.ts',
  // Test files share a migrated database only for plugins known to be ours: a new one outside plugins/ is named (2026-12-23).
  'tooling/composition/test/database-copy-plugins.test.ts',
  'tooling/obvious/test/settings.test.ts',
  'verification/test/feature-map.test.ts',
]

/**
 * The recorded lists no guard names: an import or a recorded read selects them, so no landing runs them for nothing. The
 * small check before the queue runs the ones a declaring change reaches (`tooling/preflight/recorded-lists.ts`). A slow one
 * stays with the gate (2026-12-25): `docs/test/catalog-projection-generator` (27 recorded seconds).
 */
export const recordedLists: ReadonlyArray<string> = [
  'apps/cli/test/command-budget.test.ts',
  'apps/cli/test/exposure-audiences.test.ts',
  'apps/cli/test/person-only.test.ts',
  'apps/web/test/setting-kinds.test.ts',
  'packages/runtime/test/reads-without-programs.test.ts',
  'packages/sdk/test/codegen.test.ts',
  'plugins/agent-loop/test/contributions-snapshot.test.ts',
  'plugins/agent-runtimes/test/contributions-snapshot.test.ts',
  'plugins/config/test/builtin-descriptions.test.ts',
  'plugins/runs/test/runs-storage.test.ts',
  'tooling/audit/test/exposure-channels.test.ts',
  'tooling/composition/test/core-split.test.ts',
  'tooling/plugin-contracts/test/generate.test.ts',
]

/**
 * The `unit` files every selection runs, because they check the tree by reading it — a glob over the sources, a scan of
 * every manifest, a build of the page — and an import edge never shows what they read. Vitest's record names the modules
 * a test file imported, so a change these files would catch selects none of them: on 2026-12-06 twelve of the 27 red
 * files on main were in this list, and every landing gate (which ran the changed files) passed over them.
 *
 * Measured on emi (4 workers): the repository scanners 26 s, the builds 35 s, the long pole. Keep the whole list well
 * under a minute: a slow guard is split or made cheap, not dropped.
 *
 * The two files that bundle the web UI for a budget or a scene check are not here (2026-12-08): Vite reads the page
 * sources, the test process never imports them, so they are selected by `webBuildInputs` in `test-select.ts` when a
 * change touches those sources, and by main-check's whole unit project after every push. As guards they cost the
 * landed gate 43 recorded seconds on every landing that leaves them alone (`results.json`, 84acee08).
 *
 * `*` stays inside one path segment.
 */
export const treeGuards: ReadonlyArray<string> = [
  ...guardedLists,
  // Repository scanners.
  'apps/cli/test/bootstrap-imports.test.ts',
  // `apps/cli`'s command files are listed by `node --run commands:check`, a lint step the gate and the preview both run.
  'apps/cli/test/core-imports.test.ts',
  'apps/cli/test/render-parity-runs.test.ts',
  'apps/cli/test/render-parity-triggers.test.ts',
  'apps/cli/test/render-parity.test.ts',
  'apps/web/test/control-radius.test.ts',
  // It walks each plugin's `src/ui` it lists: deleting the activity panel's folder turned it red on main (2026-12-18).
  'apps/web/test/copy-guard.test.ts',
  'apps/web/test/no-native-select.test.ts',
  // Running state is a still dot or a sweep on its words; the composer send progress is the one spinner (owner, 2026-12-16).
  'apps/web/test/running-mark-guard.test.ts',
  'apps/web/test/raw-token-debt.test.ts',
  // Every scene fixture against its operation's output: a contract change under `plugins/*/src` reaches it by path only.
  'apps/web/test/scene-fixtures.test.ts',
  'apps/web/test/shell-actions.test.ts',
  'apps/web/test/theme-tokens.test.ts',
  // QA 2026-12-12 #4: the turn rail's narrow reset, read from the source YumCSS folds.
  'apps/web/test/turn-rail-narrow.test.ts',
  // A module that reads the address bar itself: found only by a full gate run (2026-12-23).
  'apps/web/test/url-state-guard.test.ts',
  'apps/web/test/vite-optimize-deps.test.ts',
  'packages/kernel/test/hash.test.ts',
  'packages/runtime/test/builtin-imports.test.ts',
  'packages/runtime/test/builtins.test.ts',
  // The shipped default profile and every committed profile's plugin switches decode against their built-in Schemas
  // (2026-12-08: a stale key refused the boot).
  'plugins/config/test/committed-profiles.test.ts',
  // The modules the unit project's config loads are named one by one: a new import in one of them reaches the test by
  // path only (2026-12-23: heavy-runs.ts gained parsed-command.ts and main went red).
  'tooling/vitest/test/config-inputs.test.ts',
  // docs/research stays deleted: council rounds live outside the public repository (2026-12-13, PR #22 recreated it).
  'plugins/project-checks/test/no-docs-research.test.ts',
  // What the build imports from `tooling/` restarts an updated server: a new import there reaches the test by path only.
  'plugins/plugin-manager/test/build-tooling.test.ts',
  // Seven status-bar chips copied one 20 px segment before the kit had one (2026-12-18).
  'plugins/ui-kit/test/kit-reuse.test.ts',
  'tooling/agents-md/test/*.test.ts',
  // The frozen barrels of notrecode/no-barrel still offend, each with its reason (2026-12-13, fan-in).
  'tooling/antislop/test/no-barrel.test.ts',
  // Every lint rule is error or off, and no warning cap is left but the kernel-root one (owner, 2026-12-13).
  'tooling/antislop/test/rule-severity.test.ts',
  'tooling/capture-freshness/test/*.test.ts',
  // Only runs that installed for themselves share unit passes with other checkouts (2026-12-23).
  'tooling/cache/test/frozen-install-callers.test.ts',
  // The composition guards G1–G15 (plans/work composition, wave 0): each frozen list next to its test only shrinks.
  'tooling/composition/test/apps-deps.test.ts',
  'tooling/composition/test/builtin-home.test.ts',
  'tooling/composition/test/evidence-home.test.ts',
  'tooling/composition/test/no-raw-ui.test.ts',
  'tooling/composition/test/packages-no-plugin.test.ts',
  'tooling/composition/test/boundary.test.ts',
  'tooling/composition/test/cli-core-gate.test.ts',
  // A plugin's server side that imports its drawings puts the UI framework in every server's memory (10 MB, 2026-12-24).
  'tooling/composition/test/server-start.test.ts',
  'tooling/antislop/test/rule-paths.test.ts',
  'tooling/plugin-boundaries/test/cli-commands.test.ts',
  'tooling/quarantine/test/quarantine.test.ts',
  // Every guard that parses the sources, over one reading: vocabulary, tooltips, YumCSS bindings, panel params, hints,
  // plugin boundaries, glyphs, notices, hover and pane styles, URL state, owner names, heavy migrations, the
  // scripted jj flags (owner, 2026-12-07), conflict markers in Markdown, the test free-disk floor, watch tails, Node imports, the one highlighter, the words of a view, clickable rows and the
  // composition guards G1, G2, G4, G5, G6, G8, G10, G12, G14, G15 and G16, and the god-plugin ranking.
  // How every SQL statement of the sources searches: one that reads a whole growing table is refused.
  'tooling/sql-plans/test/sql-plans.test.ts',
  'tooling/tree-rules/test/tree-rules.test.ts',
  // A folder the root tsconfig does not list has no typecheck: a script failed four ways unseen until 2026-12-24.
  'tooling/typecheck/test/coverage.test.ts',
  // A ui-kit or ui-devtools user declares @effect/ui: its npm peer 404s and breaks lockfile regeneration (2026-12-19).
  'tooling/workspace-cycles/test/ui-peer-declared.test.ts',
  // Builds: the bundler reads the modules, the test process never imports them.
  'apps/cli/test/bundle-ascii.test.ts', // REPL build and check, 167 ms on emi (2026-12-27). Chunk modules omit resolution inputs.
  'apps/cli/test/entry-chunk.test.ts',
  'apps/cli/test/thin-import-graph.test.ts',
  'apps/web/test/boot-preload.test.ts',
  'apps/web/test/styles.test.ts',
  'plugins/docklayout/test/bundle-budget.test.ts',
  'packages/sdk/test/browser-bundle-size.test.ts',
]

/** A path name as a matcher: `*` stays inside one path segment, which is the whole of the globbing needed. */
export const segmentPattern = (pattern: string) =>
  new RegExp(
    `^${pattern
      .split('*')
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]*')}$`,
  )

const patterns = treeGuards.map(segmentPattern)

/** The tree guards among the files the `unit` project collects: a name it no longer collects is not run. */
export const treeGuardsIn = (universe: ReadonlyArray<string>) => universe.filter(file => patterns.some(pattern => pattern.test(file)))
