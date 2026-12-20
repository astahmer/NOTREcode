# effect-traits vs notrecode (Effect 4.1.7 pinned) — 2026-12-12

Repo: <https://github.com/devinjameson/effect-traits>, cloned at `b85cebc` (2026-12-12), read, deleted.
Research only: no notrecode edits, no tests, no builds.

## 1. What it offers

Not a library: a rule collection, `private: true`, unpublished, no LICENSE file.

1. 46 "traits" in `.agents/traits/` — one Markdown each, front matter `name / subject / requirement / applicability / purpose` plus a code example (<https://github.com/devinjameson/effect-traits/tree/main/.agents/traits>).
2. 9 oxlint JS-plugin rules in `oxlint/` — 5 `effect/*`, 4 `effect-ui/*` — each with a `.md` doc and a `.test.ts`, loaded through `oxlint/effect.ts` and `oxlint/effect-ui.ts` (<https://github.com/devinjameson/effect-traits/tree/main/oxlint>).
3. `oxlint/rules.json`: trait↔rule map with severity, `covers: all|part`, a sanctioned `exempt` list (`**/e2e/**`), and 4 rules they run through `@effect/tsgo` type-aware.
4. Install = copy the files into the consuming repo and record the source commit; no package.

```ts
// tag-each-failure-reason: one tagged error per reason, data the caller needs
SnapshotGap // { expectedSequence, receivedSequence } — not one error + message string

// use-null-for-a-model-without-state
const HomeDef = Html.component({ name: "Home", model: Schema.Null, message: HomeMessage })

// build-view-pieces-as-fragments / render-optional-children-with-and
const slidePicker = DeckEditorDef.fragment((h, slides) => h.nav(slides.map(tab)))
const view = DeckEditorDef.view((h, model) => h.main(condition && slidePicker(h, model.slides)))
```

## 2. Effect version targeting, and 4.1 compatibility

`package.json` has **no `effect` dependency and no `peerDependencies`**: devDeps only `@oxlint/plugins` 1.96.0, `oxlint` 1.96.0, `@types/node` 24.19.4, `typescript` 7.0.2, `engines.node >=22.18.0`. So it is version-agnostic at package level; compatibility is the API surface its docs/traits name plus the shape of each AST rule. The 9 plugin rules import no `effect` at all (AST + `context.sourceCode` only), so they cannot break on a version bump.

Checked against `~/.references/effect-4.1.0` and the installed `effect` 4.1.7:

1. `Schema.Null` — `Schema.ts:3081` ✓.
2. `Option.gen` `Option.ts:2423`, `Result.gen` `Result.ts:1530`, `Option.getOrNull` `:941`, `getOrUndefined` `:972`, `toArray` `:1821`, `Effect.fromResult` `Effect.ts:1905` ✓ (the `use-named-combinators` targets).
3. `Array.isReadonlyArrayEmpty` / `isReadonlyArrayNonEmpty` — `Array.ts:878/932` ✓ (`prefer-effect-array-helpers`).
4. `TestClock.adjust(Duration.Input)`, so `"8 days"` works — `testing/TestClock.ts:632` ✓.
5. `@effect/vitest` `it.effect` and `assert` — `packages/vitest/src/index.ts:259` ✓; notrecode tests already import both.
6. `Data.TaggedError` `Data.ts:777`, `Schema.TaggedError`, `Socket.WebSocketConstructor` `socket/Socket.ts:866` ✓.
7. Effect UI at notrecode's pin `@effect/ui@4d6d7ec`: `Def.fragment` (`Component.d.ts`), `$.evolve` + `UiStruct.evolve` (`UiStruct.d.ts`), `Story`/`Scene`/`Play` harnesses (`Command.d.ts`) all present ✓. notrecode already has 357 `Def.fragment` and 324 `$.evolve` call sites.

Nothing in the traits uses a removed 3.x API (`ManagedRuntime` appears only as something to avoid; no `effect/unstable/*`). **Verdict: matches Effect 4.1.** Two caveats: the optional type-aware half pins `@effect/tsgo` 0.76.2 + `oxlint-tsgolint`, a second TypeScript toolchain beside notrecode's `tsrs 7.1.0-beta.tsrs4` (⚠ unverified how it behaves on 4.1); and the Effect UI traits track the unreleased `@effect/ui` pin, so an upstream rename breaks the rule patterns.

Toolchain fit is exact: notrecode pins `oxlint` 1.96.0 (catalog in `pnpm-workspace.yaml`), the same version, and TS plugin files load natively on Node ≥22.18 (notrecode runs 24) — <https://oxc.rs/docs/guide/usage/linter/js-plugins.html>. So the rule sources copy in with no build step; `.oxlintrc.json` already loads three `.mjs` JS plugins.

## 3. Where it would fit in notrecode

1. `.oxlintrc.json` `jsPlugins` + `rules`: two new entries, `effect-traits` → `./tooling/effect-traits/effect.ts`, `effect-traits-ui` → `./tooling/effect-traits/effect-ui.ts`.
2. `tooling/lint-ratchet/caps.json`: a baseline cap per noisy rule (precedent: `notrecode(no-effect-gen-arrow)` = 898); a rule with no cap is cap 0, so caps must land in the same change.
3. `apps/web/src/web/effect-ui/island.ts:63` and 7 more files: `model: Schema.Struct({}), init: () => ({})` → `Schema.Null` / `null` (`settings-dialog.ts:104`, `settings-sections-part.ts:250`, `status-menu-view.ts:77`, `tips-host.ts:10`, `history-menu-view.ts:82`, `tab-menu-view.ts:312`, `page-dialog-view.ts:76`).
4. `apps/web/test/*.effect.test.ts`: 786 harness bindings named `s` (all `Story`/`Scene`/`Play` kinds), 1000 that don't end in their kind.
5. `packages/kernel/src/hints.ts:24`: `switch (kind)` on `ResolutionErrorKind` → `Match.tagsExhaustive`. 294 `switch (` repo-wide (58 apps/web, 19 apps/cli, 13 plugins/federation).
6. `plugins/agent-loop/src/queue.ts:5`: `import { Array as Arr }` — the `keep-effect-import-names` case; 2782 `.length` emptiness comparisons repo-wide.
7. Views for `split-large-components-by-role` / `compose-views-by-visible-role`: `shell-actions.ts` 2608, `thread-view-part.ts` 2492, `discover-component.ts` 2053, `timeline-component.ts` 1785.
8. `declare-each-list-once`: the kernel's operation, contribution and channel tables and the generated CLI/MCP/web command lists.

## 4. Pick list

| # | Item | Pick | Why |
|---|---|---|---|
| 1 | `use-null-for-a-model-without-state` (error) | adopt | 8 sites, `Schema.Null` exists in 4.1, catches a type hole (`{}` checks nothing) |
| 2 | `tag-each-failure-reason`, `test-effects-with-effect-vitest`, `evolve-model-fields`, `reserve-pascal-case-for-components`, `name-ui-messages-as-facts` | adopt | traits only, no findings — they codify what notrecode already does (`Schema.TaggedError`, `it.effect`, `$.evolve`) |
| 3 | `compose-views-by-visible-role`, `explain-surprises-not-statements` | adopt | review guidance for the 1.5–2.5k-line views, no lint tokens |
| 4 | `render-optional-children-with-and` (warn) | adapt | 178 candidate ternaries in views; land as warn + baseline cap, not error |
| 5 | `use-named-combinators` (warn) | adapt | narrow shapes (`Option.getOrNull`, `Effect.fromResult`, `Record.*`); warn + cap, burn down |
| 6 | `separate-yields-from-the-return` | adapt | auto-fixable whitespace rule, ~1708 potential sites: one `oxlint --fix` pass, land alone to limit conflicts |
| 7 | `prefer-effect-array-helpers` | adapt | 2782 emptiness comparisons: rule on with a cap, fix new code only |
| 8 | `dispatch-unions-exhaustively` | adapt | reports *every* `switch` (294); narrow the rule source to tagged-union dispatch before enabling |
| 9 | `keep-effect-import-names` | adapt | 1 real hit today, cheap enforcement |
| 10 | `split-large-components-by-role` | adapt | threshold policy (≈150 non-view/500 total lines) for the big shell views |
| 11 | `declare-each-list-once` | adapt | target the kernel registries and generated channel tables, not every array |
| 12 | `eslint/no-restricted-properties` for `Date.now`/`Math.random`/`crypto.randomUUID` | adapt | built-in oxlint rule, no new dependency, replaces the tsgo half of `read-time-and-randomness-through-effect` |
| 13 | `import-modules-as-namespaces` | reject | 9478 named imports vs 62 namespace imports; contradicts notrecode's per-file style |
| 14 | `import-folders-through-barrels` | reject | needs `#` alias + namespace barrels; notrecode imports relative kebab-case files |
| 15 | `name-test-harnesses-by-kind` | reject (revisit) | renaming 786 `s` bindings across 208 test files collides with parallel workspaces |
| 16 | `make-data-types-pipeable` | reject | 0 `Pipeable`/`Function.dual` uses, no external consumers yet |
| 17 | `choose-pipes-by-step-count` | reject | their own tsgo rule is `off` for the same reason; notrecode is already pipe-first |
| 18 | `eslint/no-nested-ternary` | reject | duplicate of existing `notrecode/no-deeply-nested-ternary` |
| 19 | `@effect/tsgo` type-aware runner | reject | second TS toolchain next to `tsrs`, value unverified on 4.1 |

## 5. How it would land (sketch)

```jsonc
// .oxlintrc.json
"jsPlugins": [
  { "name": "effect-traits", "specifier": "./tooling/effect-traits/effect.ts" },
  { "name": "effect-traits-ui", "specifier": "./tooling/effect-traits/effect-ui.ts" }
],
"rules": {
  "effect-traits-ui/use-null-for-a-model-without-state": "error",
  "effect-traits-ui/render-optional-children-with-and": "warn",
  "effect-traits/use-named-combinators": "warn"
}
```

```jsonc
// tooling/lint-ratchet/caps.json — today's measured baseline, burned down after
"effect-traits(prefer-effect-array-helpers)": 2782,
"effect-traits(separate-yields-from-the-return)": 1708
```

Record the copied source commit (`b85cebc`) in a README next to `tooling/effect-traits/`, as the repo's step 3 asks. Effect's own oxlint plugin is also named `effect` (<https://github.com/Effect-TS/effect/tree/main/packages/tools/oxc>), so `jsPlugins` needs the alias above, exactly as the README warns.

## 6. Risks

1. **No LICENSE** in the repo: copying rules verbatim is legally undefined. Ask the author for a license, or reimplement the 3–4 rules we actually take.
2. oxlint JS plugins are documented as **alpha and not subject to semver**; pin `oxlint` exactly (notrecode does) and re-check the plugin API on every bump.
3. Large mechanical rewrites (1708 blank lines, 786 test bindings, 2782 emptiness tests) each conflict with the 8 active thread workspaces: land them one at a time, on a quiet line.
4. Trait docs are opinions, several contradicting notrecode's AGENTS.md (namespace imports, barrels); copying the whole `oxlint/` + `.agents/traits/` set unchanged would import a conflicting style charter. Take named rules only.
5. Effect UI traits follow an unreleased `@effect/ui` snapshot; when that pin moves, re-diff the four `effect-ui` rule patterns.

Verified: clone at `b85cebc` read in full (README, 46 traits, 9 rules, tests, `rules.json`, `package.json`); API presence checked against `~/.references/effect-4.1.0` (`Schema.ts:3081`, `Array.ts:878/932`, `Option.ts:2421-2423`, `Effect.ts:1905`, `testing/TestClock.ts:632`) and notrecode's installed `effect` 4.1.7 / `@effect/ui` snapshot; notrecode counts from `grep`/read-only `node` scans over `packages/`, `plugins/`, `apps/web/src`, `apps/web/test`.
Unverified: whether `@effect/tsgo` 0.76.2's type-aware rules work on Effect 4.1; how each rule scores on notrecode's tree (no lint run, per instruction); `oxlint --fix` output for `separate-yields-from-the-return`.
