# Effect UI move: archived `Effect-TS/ui` snapshot → `effect/ui` in Effect 4.2

Status: `CANDIDATE` (owner decides the timing and the AGENTS.md Effect rule 1 change). Measured 2026-12-08 on a spike
revision that is never queued (`spike(web): move Effect UI to effect 4.2.1 effect/ui`, change `rpwmmlkxqvnq`).

VISION: ○ The web UI runs on the Effect UI that ships inside `effect` 4.2 (`effect/ui`, `effect/ui/kit`), not on the archived snapshot. missing: the move itself (one flag-day change after one prep slice).

## Resume here

| # | Step | State | Evidence / next |
| --- | --- | --- | --- |
| 0 | Locate upstream, spike pins, measure | ✓ done | 297 type errors in 130 files (below) |
| 1 | Prep slice P1: ARIA literals on Effect 4.1 | ○ | lands alone, removes 239 of 297 errors |
| 2 | Flag-day M1: pins + import codemod + manual fixes | ○ | blocked on owner OK for Effect 4.2 |
| 3 | Runtime proof: unit, system, scenes, captures, bundle | ○ | after M1 typechecks |
| 4 | Docs: AGENTS.md rule 1, plans/30, apps/web/README | ○ | in M1 |

**Resume here:** step 1. Write the ast-grep rule, run it on main, typecheck on cachyos, queue P1.

## Where Effect UI lives now (verified 2026-12-08)

1. `Effect-TS/ui` was archived 2026-12-01. Between our pin `4d6d7ec` (2026-11-26) and the archive it took 266 more
   commits; `Effect-TS/effect` `packages/effect/src/ui` has ~149 more since (`gh api …/commits?path=packages/effect/src/ui`).
2. Core and kit ship **inside the `effect` package**, from 4.2.0 (npm `latest` = 4.2.1):
   `effect/ui`, `effect/ui/html`, `effect/ui/testing`, `effect/ui/html/testing`, `effect/ui/kit`, and deep modules through
   effect's `./*` export (`effect/ui/html/Markdown`, `effect/ui/html/MarkdownParser`, `effect/ui/html/MarkdownContent`).
   No `@effect/ui` or `@effect/ui-kit` package exists on npm (404).
3. DevTools stay a separate package: npm `@effect/ui-devtools@4.2.1` (peers `effect ^4.2.1`, `@effect/platform-node ^4.2.1`),
   source `packages/ui/devtools`. `packages/ui` also holds `native` and `opentui` (not used here).
4. Every module of 4.2.1 that our snapshot had still exists (module-list diff: nothing removed). Added: `QueryPersistence`,
   `RouterStack`, `UiAtom`, `UiHttpApi`, `UiRpc`, `Virtualizer`, `html/HtmlMount`, `html/HtmlServerVite`; kit `DatePicker`,
   `Dismissal`, `NavigationLinks`, `RangeCalendar`, `Sortable*`, `Swipe`, `TimeField`, `Toaster`, `VirtualGrid`.
5. All `effect/ui` modules are marked `@stability experimental` (#11491): breaking changes may land in **patch** releases.
   Keep the exact pin (`saveExact`) and upgrade in its own commit, as today.

## Measurement (spike, `node --run typecheck:all` on cachyos)

Spike = all `effect`/`@effect/*` pins 4.1.7 → 4.2.1, `@effect/ui-devtools` → 4.2.1, `@effect/ui` and `@effect/ui-kit`
removed from the catalog and 101 `package.json` files, imports rewritten in 548 files (sed, below). Lockfile resolved;
only the existing `deploy` typescript peer warning remains.

**297 errors, 130 files.** By code: TS2345 273, TS2353 15, TS2375 3, TS7006 2, TS2741 1, TS2694 1, TS2379 1, TS2322 1.

| Area | Errors |
| --- | --- |
| `plugins/*/src/ui` | 208 |
| `apps/web/src` | 45 |
| `packages/docklayout/src/ui` | 27 |
| `packages/web-plugin/src` | 6 |
| tests (`plugins/*/test`, `packages/{kernel,runtime,runtime-contracts,transport,docklayout}/test`, `apps/cli/test`) | 10 |
| `plugins/workspace/src` (non-UI) | 1 |

| Kind | Errors | Mechanical? | Upstream |
| --- | --- | --- | --- |
| ARIA values typed: `String(bool)` no longer fits `"true" \| "false"` (`AriaBoolean`, `AriaTristate`, `aria-current`, `aria-invalid`) | 239 | yes, all 239 are `.attr('aria-*', String(x))` | ui #650 |
| Kit portals are a `div` now: `.portal(h.dialog…)` → `PartTarget<"div">` (Dialog, Drawer, Popover, AlertDialog) | 25 | sed, but styles change | ui #651, #675 |
| Menu `radioGroup` is a plain part (no `{ element, value }`); `checkboxItem` lost `checked` | 8 | by hand | ui (kit Menu) |
| `.on('mouseenter' \| 'mouseleave')` gone; use `pointerenter`/`pointerleave` | 8 | sed, behaviour check | ui #635 ⚠ attribution |
| `FileSystem.glob(pattern, { root, dot, exclude })` → one `PathFilter.Input` | 7 | by hand | effect #10149 |
| `Component.KeepAliveHelpers` removed (docklayout keep-alive typing) + 2 implicit `any` it cascades | 3 | by hand | ui |
| Test `Effect<…, Scope>` exactOptional mismatches, `Effect.runFork(Effect.promise(import…))` R widened to `any`, lazy `body` type | 6 | by hand | — |
| `ChildProcessSpawner.makeHandle` needs `exitStatus` (apps/cli test) | 1 | by hand | effect 4.2.0 |

Examples (path:line on main `ff54186e`):

```diff
- .attr('aria-expanded', String(model.settings.isOpen))          // apps/web/src/web/shell/chrome.ts:398
+ .attr('aria-expanded', model.settings.isOpen ? 'true' : 'false')
- dialog.portal(h.dialog.attr('role', 'presentation'))           // plugins/threads/src/ui/scrubber.ts:533
+ dialog.portal(h.div)                                           // role="dialog" now sits on the popup part
- .on('mouseenter', PickerMessage.Hovered({ key: row.key }))     // apps/web/src/web/views/picker-component.ts:575
+ .on('pointerenter', PickerMessage.Hovered({ key: row.key }))
- menu.radioGroup({ element: h.div.class(styles.list), value })  // apps/web/src/web/views/start-bar-component.ts:633
+ menu.radioGroup(h.div.class(styles.list))                       // value moves to the radio items ⚠ read Menu.d.ts
- fs.glob('**/ui/**/*.html', { root, exclude: ['**/node_modules'] }) // packages/docklayout/test/ui-html-scripts.test.ts:27
+ fs.glob(/* PathFilter.Input */)                                  // effect 4.2 PathFilter
```

Caveat ⚠: type errors hide behind each other; expect a second wave after the portal, Menu and KeepAlive fixes
(budget +30 %). The count is the whole repository (`--all`), not the changed-packages subset.

### Other Effect 4.1 → 4.2 core breaks to grep for (none showed in the typecheck, check at runtime)

1. `HttpRouter.toHttpEffect` / `HttpRouter.serve` now build their own router (sub-app routes no longer register on the outer
   server). Check `packages/transport` and the web server's mounted sub-apps.
2. `RpcServer.layerProtocolStdio` / `makeProtocolStdio` are functions now (MCP stdio, codemode sandbox).
3. `Yaml.parse` returns a `Result`, YAML 1.2 core resolution (config and plan readers that use effect's Yaml).
4. `Cookies.cookies` is an array (web-auth); `FileSystem.remove` adds the `DirectoryNotEmpty` tag; `Toolkit.HandlerContext`
   needs `modelOutput`; MCP string-typed tool outputs drop `structuredContent` (built-in MCP server clients).
5. `HttpApiClient` span names become `GET /users/:id` (trace readers that match on span names).

## What we gain

1. **Keyed roots**: optional root key for several mounts of the same component (ui #433) and `Root.setProps` to update a
   mounted root without remounting (ui #468) — the shell's islands and panel bodies remount today.
2. **Hot swap**: a keyed `Component.provide` swapping `Query.layer()` disposes the old cache and interrupts its fetches
   (#11229) and no longer evaluates subscriptions twice (#11574); the latest copy owns the window hot-reload hooks (ui #282);
   a failed root update commits the fallback (ui #327); `onMount` stops when a render drops its element (#11632). These
   match plugin make-before-break swaps (plans/30 §24-28).
3. **Fixes we pay for today**: duplicate event delivery in nested roots (ui #668), lazy modal Dialogs ignoring pointer input
   (#11485, #11566), focus kept across keyed reorders (ui #471, #11363), modal dialogs `aria-modal` + inert + scroll lock
   (ui #642), VirtualList ResizeObserver loop and `followEnd` snap-back (#11374, #11559), WebKit popup ResizeObserver
   (#11523), BrowserRouter scroll restore (#11638, #11639), hydration keeps server nodes while a lazy child loads (#11620).
4. **Security**: Router refuses `javascript:`/`vbscript:` (#11479), no cross-origin route URLs (#11450), mixed-case SVG URL
   attributes filtered (#11347), `Html.style` key injection closed (#11426), CSP nonce on the hydration script (#11448).
5. **Size and speed**: smaller bundles for `Query`/`MessageLog` apps (#11510), faster first list update (#11502), dev checks
   and hot-reload runtime off under `NODE_ENV=production` (#11496).
6. **New APIs worth adopting later** (separate changes): `UiRpc` (Query/Command services from `RpcGroup`, #11634),
   `HtmlMount.OnScreen` (#11633), `Renderer.onFlush` (#11577), `Router.awaitPrefetch` (#11385), `Query.Result`, kit
   `Sortable*`, `Toaster`, `VirtualGrid`.
7. **Supply chain**: npm releases with provenance attestations (checked for `effect@4.2.1`) instead of pkg.pr.new snapshot URLs; one `effect` version for core and UI.

## Behaviour changes to watch (no type error)

1. `Select`, `Menu`, `Combobox` no longer handle keys held with Alt/Ctrl/Meta (#11629): `Mod+K` and other chords inside open
   menus now reach the shell's bindings — check `apps/web/src/web/ui-control/commands.ts` key table.
2. `Tooltip` `keepOpenWhenFocused` defaults to `true` (#11462).
3. Required kit `Checkbox`/`Switch`/`RadioGroup` block native submit (#11636).
4. Portal is a `div` in the top layer, the dialog role moves to the popup: CSS that targets the `dialog` element or
   `::backdrop` (10 hits in `apps/web/src/web` and `packages/web-plugin/src`) must follow.
5. `pointerenter` fires for a tap too (ui #635): hover-preview rows must not open on touch.

## Steps

### P1 — prep slice on Effect 4.1 (lands alone, any time)

1. ast-grep rule over `apps packages plugins`:
   `$E.attr('aria-$A', String($B))` → `$E.attr('aria-$A', $B ? 'true' : 'false')`. The 4.1 snapshot types ARIA as
   `string`, so the literals compile on both versions. 239 sites; `String(undefined)` sites become `'false'` (correct).
2. Check the residual: `rg "attr\('aria-[a-z]+', String\(" apps packages plugins` → 0 matches.
3. `node --run typecheck` on cachyos, `node --run check`, queue. Removes 80 % of the flag-day errors.

### M1 — flag day (one revision; pins cannot be split)

1. Pins (`pnpm-workspace.yaml`): every `effect`/`@effect/*` 4.1.7 → 4.2.1; delete `@effect/ui`, `@effect/ui-kit`;
   `@effect/ui-devtools: 4.2.1`. Comment: "Effect UI ships inside effect (`effect/ui`, `effect/ui/kit`); only the devtools
   are a separate package."
2. Manifests: drop `@effect/ui` and `@effect/ui-kit` from the 101 `package.json` files (node script used by the spike), then
   `pnpm install --lockfile-only`.
3. Import codemod (548 files, idempotent):
   `sed -E "s#(['\"])@effect/ui-kit(/[A-Za-z]+)?(['\"])#\1effect/ui/kit\2\3#g; s#(['\"])@effect/ui(/[A-Za-z/]+)?(['\"])#\1effect/ui\2\3#g"`.
   It also rewrites `apps/web/src/vite-config.ts` chunk and dedupe lists. Residual check:
   `rg "['\"]@effect/ui(-kit)?['/]" -g '*.ts'` → 0. Leave `@effect/ui-devtools` alone.
4. Coverage keys: `@effect/ui-kit#X` → `effect/ui/kit#X` in `packages/web-plugin/src/*.kit.ts`,
   `plugins/ui-kit/test/coverage.test.ts`; regenerate `tooling/ui-scenes/index.json` with `node --run regen`, never by hand.
5. Mechanical: `.portal(h.dialog…)` → `.portal(h.div…)` (25), drop `attr('role', 'presentation')` on portals;
   `'mouseenter'|'mouseleave'` → `'pointerenter'|'pointerleave'` (8).
6. By hand (~30 sites): Menu `radioGroup`/`checkboxItem` (8), `FileSystem.glob` → `PathFilter` (7), docklayout
   `KeepAliveHelpers` (3), tests and `entry.ts`/`sources.ts` types (7), `makeHandle` `exitStatus` (1).
7. Docs in the same revision: AGENTS.md Effect rule 1 (below), `~/.references/effect-4.2.x` checkout named there,
   [plans/30-effect-ui.md](../30-effect-ui.md) dependency rows (lines 112, 166, 315), `apps/web/README.md`, the comments in
   `apps/web/src/build.ts`, `vite-config.ts`, `bundle-size.ts` that name `@effect/ui*`.
8. Upstream bugs still open in 4.2.1 (checked 2026-12-18 on `main` `5f985545`):
   1. Carry the born-trim patch (4b032144) until [Effect-TS/effect#12035](https://github.com/Effect-TS/effect/issues/12035)
      is fixed upstream: port `patches/@effect__ui@0.0.0.patch` to an `effect@4.2.1` patch of
      `dist/ui/internal/kernel.js` (`settle`), and keep `apps/web/test/ui-settle-collect.system.test.ts` green.
   2. Keep the 250 ms resource-watch coalescing (ce8a1c94) until
      [Effect-TS/effect#12036](https://github.com/Effect-TS/effect/issues/12036) is fixed upstream: the shared McpServer
      `notificationsQueue` is still unbounded.

Proposed AGENTS.md Effect rule 1 (the owner decides):

> 1. Effect 4.2, pinned exactly (its `effect/ui` modules are experimental and may break in patch releases; upgrade in its
>    own commit). Module paths: `effect`, `effect/workflow`, `effect/rpc`, `effect/http`, `effect/sql`, `effect/ui`,
>    `effect/ui/html`, `effect/ui/kit`, … No `effect/unstable/*`. Effect UI DevTools are `@effect/ui-devtools`, same version.

Also architecture rule 9: "`@effect/ui`, `@effect/ui-kit`" → "`effect/ui`, `effect/ui/kit`".

## Order

P1 → (owner OK) → M1 on a fresh main with the land queue idle → runtime proof → land → retake captures in the same
line. Nothing else touching `apps/web` or `plugins/*/src/ui` should be in the queue while M1 runs: rebasing 650 files over
other UI lines is the main cost. Announce a 2-hour UI freeze.

## Test strategy

1. Typecheck: `node --run typecheck:all` on cachyos after each sub-step (5, 6); target 0.
2. Unit: `CI_HOST=cachyos remote-test.sh <ws> node --run test:unit` — 243 files import `effect/ui/testing`, 233
   `effect/ui/html/testing`: Scene and TestHost suites carry most of the proof.
3. ui-kit coverage: `plugins/ui-kit/test/coverage.test.ts` must list every kit component a view imports under the new keys;
   the Dialog, Drawer, Popover, Menu, Tooltip, Select, Combobox scenes in `packages/web-plugin/src/effect-ui-kit.kit.ts`
   cover the portal and Menu changes.
4. Scenes and captures: `NOTRECODE_SCREENSHOTS=1 node --run proofs:generate -- --group <g>` for every group whose capture
   shows a dialog, popover, drawer or menu; compare against main's images (portal + top-layer CSS is the visual risk).
5. System: `node --run test:system` on cachyos (real browser: focus trap, inert, scroll lock, `Mod+K` in open menus, tap vs
   hover on 390 px).
6. Bundle: `node apps/web/build.ts` + `apps/web/src/bundle-size.ts` budgets; record before/after; never raise a budget
   without the measured reason.
7. CLI bundle: `node apps/cli/build.ts --no-binaries` and `notre --help` (Effect 4.2 core moved under the CLI too).
8. Scratch server (`verify-notrecode`, `--port 0`): plugin disable/enable/hot reload of one UI plugin, phone width.

## Risk to the live server

1. The live server (:7340, notre-live) only changes when `notre-update` builds main; M1 never touches it before landing.
2. Risks after landing: a dialog that cannot be closed (focus/inert regression), a keyboard chord now swallowed or leaked
   (#11629), MCP/RPC stdio servers if `layerProtocolStdio` call sites are missed (typecheck catches these), HttpRouter
   sub-app isolation changing which routes the web server answers (runtime only — system tests cover `/api` and islands).
3. Persisted UI state: `QueryPersistence` is new, nothing stored by the old snapshot changes format; hydration state now
   ships root props (ui #472) — server and client come from one build, so no skew.

## Rollback

M1 is one revision. Roll back with `jj revert` of M1 (pins, lockfile, imports and docs revert together), land it, then
`notre-update`. P1 stays (it compiles on both). Before landing M1, keep the last good CLI bundle the updater built so the
owner can restart on it without rebuilding.

## Estimate

| Part | Time (one executor) |
| --- | --- |
| P1 ARIA codemod + check + land | 1 h |
| M1 pins, manifests, imports, keys, regen | 1 h |
| M1 mechanical portal / pointer fixes | 1 h |
| M1 by-hand fixes (~30 sites) + second error wave (+30 %) | 4–5 h |
| Runtime proof: unit, system, captures, bundle, scratch server | 3–4 h |
| Docs + review + landing | 1 h |
| **Total** | **~1.5 days** (11–13 h), of which ~6 h under a UI freeze |

## Timing recommendation

Land P1 now (no dependency on 4.2). Do M1 in the next quiet window with the land queue idle (overnight or after the
current web-ux batch drains), not mid-batch: it touches 650 files across every UI plugin. Waiting longer only grows the
gap (~149 upstream UI commits in 7 days, experimental patch-level breaks), and the archived snapshot gets no fixes.
