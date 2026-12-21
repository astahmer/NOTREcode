# Themes v2: a theme can change the whole look, be forked, diffed, previewed and shared

Owner, 2026-12-06: "can we make 100% custom themes that drastically change the look? should themes carry layouts/slots or
stay separate while plugins can ship themes? easy theme export, base a theme on another with quick diffs, theme previews
with screenshots". The blind three-seat review scored theming 3 / 4 / 4. Composability and the ranked order:
[composability](composability.md); profile export of the picked theme: [portability](portability.md). Status tags as in
[plans/README.md](../README.md).

## 1. Where we are (main `vsqqklou`, 2026-12-06)

Landed today: the animated theme contract (`qxqszpun`: a decoration module, a frame budget, Motion and reduced motion),
Koi Pond at 60 fps, Glyph Reef (`musuxkrq`), an animated theme moving once picked (`oxlktwxz`), Appearance showing Light,
Dark and System first with themes folded (`qqvppoqw`), one softer overlay backdrop (`rrvwnurw`), a missing theme chunk
falling back to the theme's colours. Landed later the same day (review, main `ruxnxxtu`): round 40's kit (`tztytswy`,
`tyozoysx`, `omwqlkxn`), the self-hosted Geist pair (`zzmwyluu`), round 41's UI-kit panel (`qnoltkkl`, `nqnsxukz`),
theme cards with the theme's picture and an Animated mark (`tsvkoxzm`), every animated theme at 60 fps (`tnuzwwss`),
Koi Mosaic drawn live (`znxqzttq`), a reading sheet over a theme's picture (`mlvurlsm`) and the light/dark audit
(`prsplosoy`). Their kit is what T5 references; this plan does not define the kit's components.

### Review claims, verified

| # | Claim (seat) | Verdict | Evidence |
| - | ------------ | ------- | -------- |
| 1 | `ThemeEntry` is 17 hex colours per scheme plus a decoration; no type, radius, spacing, density, shadow, motion or component overrides (all) | ✓ | `packages/runtime-contracts/src/ui.ts:372-408` |
| 2 | A decoration `module` must be a bundled `./theme/*` export; a third-party scene draws nothing (Opus, Sol) | ✓ (by reading) ⚠ (not run) | `ui.ts:364`; `apps/web/src/web/theme-painter.ts:70-75` looks only in `themeDecorations` (`theme-decorations.gen.ts`, four first-party rows) and returns false otherwise |
| 3 | Built-in names fixed in code (Opus) | ✓ | `apps/web/src/web/theme.ts:13`, `packages/design/src/tokens.ts:189` (`themeNames`), `themeColorPairs` :345 |
| 4 | The profile's theme parser recognises only built-in words (Sol) | ✓ | `apps/web/src/web/theme.ts:114-125` (`themeWords`: contrast, warm, graphite, default) |
| 5 | Layout lives on the profile, not the theme (Flash) | ✓ | `packages/runtime/src/config.ts:281-283` |
| 6 | The TUI resolves its own palette (Sol) | ✓ | `apps/tui/src/app/theme.ts` (roles → `DesignStyle`, dark only); both read `packages/design/src/tokens.ts` |
| 7 | No theme export, import, `extends` or diff (all) | ✓ | `plugins/themes/src/` holds `builtin.ts`, `plugin.ts`, `catalog.gen.ts`, `theme/`, `vendor/`; no such operation |
| 8 | Previews are catalog screenshots only (Opus, Flash) | ✓ | theme cards show the theme's own picture (`tsvkoxzm`, landed), no capture of the real UI per theme |
| 9 | Spacing is a fixed scale in code (inferred) | ✓ | `packages/design/src/tokens.ts:166-184` `spacingTokens` |

## 2. Decisions

| #   | Decision | Status |
| --- | -------- | ------ |
| T1  | **Full token roles.** A theme scheme carries optional role groups beside `colors`: `type` (UI and mono family, a size ramp step, weights, line height), `radius` (control, row, popover, card; clamped to DSH's scale by default, `unclamped: true` to leave it), `spacing` (density: `compact` / `cozy` / `comfortable` as a multiplier over `spacingTokens`), `shadow` (none / quiet / raised, per elevation), `motion` (duration scale, easing set, `none`). Every role is optional: an absent role keeps the default, so today's 17-colour themes stay valid. Values are typed and bounded (no free CSS strings), so a theme cannot break layout or inject CSS. | `PREFERRED` |
| T2  | **`extends`.** `ThemeEntry.extends: <theme id>` resolves the parent first, then the child's roles over it, one level per step, cycles refused at decode. A theme forked in Settings is a child with only its overrides. | `PREFERRED` |
| T3  | **Themes are data, with operations on every channel.** `themes.export` (one theme, resolved or as authored, `notre1.` share string reusing the `config.export` envelope), `themes.import` (preview first, then `apply`), `themes.diff` (two themes or a theme against its parent: one row per role key, `from` → `to`), `themes.fork` (writes a child with `extends`). A user theme lives in the installation's config, not in a plugin file. | `PREFERRED` |
| T4  | **Previews are painted by the page.** Settings › Appearance paints a theme into scoped miniature scenes (thread, composer, a panel), live and with no reload, the way VS Code's theme picker and shadcn's themes page do: any theme, or a fork beside its parent. The still pictures of built-in and marketplace themes come from our own CI's deterministic captures (`apps/web/test/scene-captures.ts`) and ship as data with the theme. A `themes.preview` operation that renders PNGs on a person's installation is `REJECTED` (lead's second pass, 2026-12-06): it would need a headless browser on every server (laptop, VPS, worker) for something the page paints itself. | `PREFERRED` |
| T5  | **Component variants by reference, not by code.** A theme may pick a variant per kit component from a closed set the kit declares (`button: "flat" \| "outline" \| "solid"`, `row: "lined" \| "plain"`, `panelHeader: …`). The kit (round 40/41 work) owns the variants and their CSS; a theme only names them. Free per-component CSS overrides are `REJECTED` (they fork the shell and break every update). | `PREFERRED` |
| T6  | **Third-party decorations load from the plugin's own folder.** The painter tries the bundled map, then `ui.module` for an installed plugin's decoration, under the same frame budget, Motion and reduced-motion rules. Shared with composability P8. | `PREFERRED` |
| T7  | **Layout stays separate from themes.** A theme never carries a layout, slot arrangement or plugin set: switching colours must not move a person's dock (all three seats agreed). | `DECIDED` (owner ask, review consensus) |
| T8  | **A "look" is a pack.** A pack bundles a theme, a docklayout preset and a kit variant set, and a profile may name a look; applying a look shows each part and can take only some. Plugins ship themes, layout presets and looks as declared data. | `PREFERRED` |
| T9  | **The TUI reads the same tokens.** The TUI maps `colors` (it already does through `tokens.ts`) and ignores roles a terminal cannot paint (radius, shadow, motion), named in `themes.describe` as "web only". | `PREFERRED` |
| T10 | Theme marketplace listing with preview images (marketplace M6's theme step) consumes T3 and T4; no separate design. | `PREFERRED` |
| T11 | Arbitrary fonts loaded from the network in a theme | `DEFERRED` ([31](../31-deferred.md)): CSP, privacy and first paint; local and system font families only |

## 3. Performance gates

Floor from [composability §3](composability.md#3-performance-gates-todays-numbers-are-the-floor). Theme-specific:

1. Web entry stays ≤ 71 023 B gz and initial ≤ 340 062 B gz (measured 2026-12-06, Apple M4): role resolution is a
   pure function over the decoded theme, in the theme chunk, not the entry.
2. Switching theme repaints with one `data-theme` change and one custom-property block; no layout of the panels changes
   unless density or type changed. Bench: `verification/bench/web-frame` gets a "switch theme" step; floor recorded by T1's slice.
3. An animated decoration keeps its declared fps and stops off screen (already enforced by `qxqszpun`).
4. The live preview paints inside one scoped container: it adds no chunk to the entry and never repaints the shell.

## 4. Slices (failing-first)

| Slice | What | Fails first | Depends | State |
| ----- | ---- | ----------- | ------- | ----- |
| T1a | Role groups in `ThemeSchemeColors` (rename to `ThemeScheme`), decode bounds | `packages/runtime-contracts/test/theme-entry.test.ts`: a theme with `radius.control: 5` and `spacing.density: "compact"` decodes; `radius.control: 40` without `unclamped` fails; free CSS strings fail | — | open |
| T1b | `packages/design` resolves roles to custom properties; the shell reads radius, spacing, type, shadow, motion through them | `packages/design/test/theme-roles.test.ts`: a compact theme yields the scaled steps; a default theme yields today's values byte for byte | T1a | open |
| T2 | `extends` resolution and cycle refusal | same test file: child over parent; a cycle fails decode with both ids | T1a | open |
| T3 | `themes.export/import/diff/fork` in `plugins/themes` | `plugins/themes/test/portable.test.ts`: export → import round trip equal; diff of a fork lists only overridden keys; import of a theme with an unknown parent previews the error | T2 | open |
| T4 | Scoped live preview in Settings › Appearance (mini scenes; a fork beside its parent); CI captures as the catalog's pictures | `apps/web/test/theme-preview.system.test.ts` (runs on cachyos): picking a theme repaints only the preview container, the page's own theme is unchanged until Apply | T3 | open |
| T5 | Kit variant references | `packages/web-plugin/test/kit-variants.test.ts`: a theme naming `button: "outline"` gets the kit's outline class; an unknown variant fails decode | kit (landed 2026-12-06) | open |
| T6 | Third-party decoration from `ui.module` | `apps/web/test/theme-painter.test.ts`: an installed plugin's decoration paints | — | open |
| T7 | Profile theme words accept any registered theme id | `apps/web/test/theme.test.ts`: a profile naming a plugin's `koi-pond` picks it (today: falls to default) | — | open |
| T8 | Looks as packs (theme + layout preset + kit variants) | `plugins/plugin-manager/test/look-pack.test.ts`: apply a look, undo restores all three | T3, portability R2 | open |

Resume here (checked on main `ruxnxxtu`, 2026-12-06): no slice built; T1a, T6 and T7 are independent and can start
now, T5 is unblocked. Slice ids name the decision they build (the council slices below were renumbered from T9–T11,
which collided with decisions T9–T11).

## 5. Blind council 2026-12-06 (per-question seats), verified

Q3 (theming): Sol 4, Opus 5, Flash 6 (web colour theming 8, full custom look 4).
New claims only, checked on main `wntxnksu`.

| # | Claim (seat) | Verdict | Evidence |
| - | ------------ | ------- | -------- |
| 10 | The `info` role is required but never painted (Opus) | ✓ | `packages/design/src/theme.ts:27` lists it; nothing reads `roles.info` in `semantic()` |
| 11 | Built-in themes are hard-coded selectors in the preset, so a new built-in is a source edit (Opus) | ✓ | `packages/design/src/preset.ts:73-76` (`_warm`, `_contrast…`) |
| 12 | Geist is named with no `@font-face`: it silently falls back (Flash, Sol q6) | fixed | `zzmwyluu` self-hosts the pair: `apps/web/src/web/base.css:8,18` |
| 13 | TUI takes only built-in names and always paints dark (Opus, Flash) | ✓ | `apps/tui/src/render/design-style.ts:59-60`, `apps/tui/src/runtime.ts:111` |
| 14 | A picked theme whose plugin is off paints the default with no notice (Flash) | ✓ | `apps/web/src/web/theme-painter.ts:111-114` hides and returns `false`; nothing tells the person |
| 15 | A decoration's `decorate` runs on the page thread with full DOM access (Opus) | ✓ shape, ⚠ risk | `packages/web-plugin/src/theme-decoration.ts:20-23`; the worker path exists for scenes |
| 16 | Maker, graph and agent colours are deliberately unthemable (Flash) | ✓ by design | `packages/design/src/theme.ts:34`; kept |
| 17 | Shell primitives carry no `data-part`/`data-variant` hooks a theme could target (Opus) | ⚠ | not traced; T5 decides through the kit's variants |
| 18 | Web and design READMEs disagree on `prefers-color-scheme` vs `data-scheme` (Opus) | ⚠ | not traced |

| #   | Decision | Status |
| --- | -------- | ------ |
| T12 | **One path for built-in and contributed themes.** `default`, `warm` and `contrast` become `Theme` contributions like any plugin's; the preset loses its per-theme selectors; `themeNames` disappears from shell code. | `PREFERRED` |
| T13 | **A theme that cannot paint says so.** A picked theme whose plugin is off or missing paints the default and shows one notice with the recovery ("Turn on <plugin>" / "Pick another theme"). | `PREFERRED` |
| T14 | **Third-party scenes run in the worker only.** Main-thread `decorate` stays for first-party (bundled) themes; a `Module` decoration (T6) may only use the worker scene contract. | `PREFERRED` |
| T15 | `info` is painted (link and info notices) or removed from the role list; no required role that paints nothing. | `PREFERRED` |
| T16 | **The Animated mark only for a scene that moves continuously.** A theme card carries the mark when its scene animates every frame (Koi Pond, Glyph Reef, Koi Mosaic), not when it only declares an `animation` it barely uses; the contract says which (`continuous: true` beside `fps`, or the scene's own declared kind). | `DECIDED` (lead for the owner, 2026-12-06) |
| T17 | **Adaptive resolution first.** An animated theme's canvas shrinks itself (a lower backing-store scale, then back up with headroom) when frames run past their budget, inside `serveThemeScene`, before any deeper renderer work (dirty rectangles per layer stay deferred). Closes the CPU-path shortfall of `plugins/themes/README.md` (Dither Dunes 12, Braille Stars 15, Snow Pines 32 fps). | `DECIDED` (lead for the owner, 2026-12-06) |
| T18 | **A seasonal theme lives in its own git repository.** The Christmas theme leaves `plugins/themes`: its own repo holds the manifest (colours, decoration entry, `decorationApi: 1`), the scene and a prebuilt bundle committed at a tag with three.js inside (no build on install). It installs with `notre plugins install <git-url>#<tag>`; `plugins update` and `plugins revert` move it. The Christmas theme was never on main (a local branch carried it), so main needs no deletion. Megacook 2026-12-20 (Opus 5.5 and Sonnet 5.5 only, one provider): references Obsidian, HACS, Grafana, VS Code. | `DECIDED` (lead for the owner, 2026-12-20; the owner may veto) |
| T19 | **Pin the commit, check the bytes.** The lock entry stores the SHA the tag resolved to and the bundle hash, checked before load; a revert restores the previous SHA. | `DECIDED`, built 2026-12-20 (uncommitted): a moved tag is refused by `plugins update` unless `--accept-moved-tag`; the content hash must equal the lock integrity before a plugin loads (`admit` host option, hint `notre plugins sync`); `plugins revert` puts the lock entry back (`plugins.followRevert`, called by the host's `afterRevert`). Test `plugins/plugin-manager/test/lock-pin.system.test.ts`. Before: SHA (`resolved.commit`) and tree hash (`integrity`) are stored (`contracts.ts:66-77`, `sources.ts:126`); the hash is checked at install/`plugins sync` only (`manager.ts:1014`, `:1282`), not at load (the shim just imports the content dir, `store.ts:126`); `plugins update` re-fetches the ref and overwrites SHA and hash with no flag when a tag moved (`manager.ts:1232`); `plugins revert` restores shim files only (plugin-host history), the lock entry is not rewritten. Missing: load-time hash check, moved-tag refusal in `update`, lock rewrite on revert. |
| T20 | **The page owns the worker and enforces the budget.** A third-party decoration (T6, T14) runs in a worker the page creates: ready handshake with a timeout, a small fixed message set (`init`, `resize`, `pause`, `reduced-motion`, `stop`), frames reported back; a worker that stalls or stays over budget is terminated and the theme paints its colours with one notice (T13). The iframe sandbox is dropped for decorations (kept only for a future plugin needing DOM UI). Correction 2026-12-20 (read of the code): Christmas is Canvas 2D (no three.js) and its ornaments (garland, countdown, snowfall) are main-thread DOM (`christmas-ornaments.ts`), so the first slice loads it as a trusted `Module` decoration (built 2026-12-20: `decoration.path`, `ui.module`, `theme-painter.ts`); the worker-only rule (T14) applies to the scene, not to a trusted plugin's DOM ornaments. | `PREFERRED` |
| T21 | **Contain the worker.** A worker served from the app's origin can still `fetch` its API. The plugin module route serves only the manifest-declared file with a fixed content type and a CSP `connect-src 'none'`, or the plugin is explicitly owner-trusted and the page says so. Colours validate per key (a bad key falls back to the default for that key). | `OPEN`. Measured 2026-12-20: the page CSP (`plugins/web-app/src/route.ts:30`) is `script-src 'self' data:; connect-src 'self'` with no `worker-src`, so a `data:` decoration module runs on the main thread with the page's same-origin reach (not contained), a `blob:` worker is refused, and a `data:` worker would follow `script-src`; a worker is no more contained than the main thread unless the plugin module route sets its own `connect-src 'none'`. A plugin panel module already loads the same way (`docklayout/sources.ts`, per the route comment; whether an isolated-tier plugin's `ui` gets the same path is unverified), so the real gate is install trust (`notre plugins permissions`), which the page should state. Pinned by `apps/web/test/theme-painter-csp.test.ts`. |
| T22 | **A fixture decoration plugin stays in the repo's tests** so the external path (T6) stays proven after Christmas leaves; the change notes say to install the theme before pulling the commit that deletes the built-in. | `PREFERRED` |
| T23 | Season auto-off (`active` date window in the manifest) | `DEFERRED` ([31](../31-deferred.md)): the first slice only moves the theme |

| Slice | What | Fails first | Depends | State |
| ----- | ---- | ----------- | ------- | ----- |
| T15 | `info` role wired | `packages/design/test/preset.test.ts`: changing `info` changes `--notre-color-info` | — | built 2026-12-07 (`cf0c213dbb`) |
| T13 | Missing-theme notice | `apps/web/test/theme-painter.test.ts`: a theme id with no contribution emits the notice | — | built 2026-12-20 (uncommitted) |
| T16 | Animated mark for continuous scenes only | `apps/web/test/theme-cards.test.ts`: a theme declaring `animation` without `continuous` gets no mark; Koi Pond keeps it | — | built 2026-12-06 (`8eefa0ad37`) |
| T17 | Adaptive canvas scale in `serveThemeScene` | `packages/web-plugin/test/theme-scene.test.ts`: frames reported over budget under `TestClock` lower the scale one step; frames back under budget raise it after the hold; reduced motion unaffected | — | built 2026-12-06 (`218404853e`) |
| T12 | Built-ins as contributions | `packages/design/test/preset.test.ts`: the preset holds no `_warm`/`_contrast` condition; byte-identical CSS for `default` | T1b | open (`_warm`/`_contrast` still in `preset.ts`) |
| T18 | Christmas leaves the main repo | with the theme repo installed, the page paints it (needs T6) | T6, T20, T21 | built 2026-12-20 (uncommitted): the loading side; the external repo `notre-theme-christmas` installs and paints on a scratch instance (desktop: scene, garland, countdown, `data:` worker under the production CSP; phone: scene not seen, see plans/17). Install from a git URL with a tag not yet tried |
| T21a | Falsifier for the worker assumption | `apps/web/test/theme-painter.test.ts`: a fixture three.js-free and a three.js bundle both draw frames in a worker under the production CSP; a throwing bundle gives default colours and exactly one notice | T6 | partly built 2026-12-20: `apps/web/test/theme-painter-csp.test.ts` pins the policy (`data:` allowed, `blob:` worker refused); a worker drawing frames under the policy was seen in a browser, not yet a test |
