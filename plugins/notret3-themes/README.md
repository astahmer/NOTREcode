# @notrecode/notret3-themes

t3code's default look and its five named colour palettes, ported as `Theme` UI contributions for the NOTREt3 pack (plan N5). Off by
default: the NOTREt3 pack turns the plugin on (`plugins.builtin.notret3-themes.enabled: true`). Turning it off leaves the
built-in themes and every other plugin's themes, as a `Theme` contribution is only data. A theme is seventeen colour roles
per scheme; `@notrecode/design/theme` places them on NOTREcode's semantic colours and fits every text role to WCAG AA.

The palettes are plain data, one document per theme in `palettes/<id>.json`, in t3code's minimal palette shape: `name`,
`appearance`, `canvas`, `accent`, `colors` (t3code role names), an optional `variants` for the other appearance, and an
optional `syntax` record (token name -> colour) carried through for renderers that take syntax colours. The generic loader
is `@notrecode/notret3-themes/palette`: `PaletteDocument` is the Schema every document decodes with, and
`loadPaletteThemes({ plugin, palettes, source, license })` maps one or more documents (each paired with its theme id) onto
NOTREcode's theme roles. Another pack or plugin ships `Theme` contributions by importing its own palette documents and
calling the same loader, with no mapping code of its own.

| Theme id          | Name    | t3code palette                                                               | Schemes     |
| ----------------- | ------- | ---------------------------------------------------------------------------- | ----------- |
| `notret3-default` | Default | built-in default (`T3_CODE_LIGHT_THEME_COLORS`, `T3_CODE_DARK_THEME_COLORS`) | light, dark |
| `notret3-chat`    | Chat    | `t3-chat`                                                                    | light, dark |
| `notret3-grove`   | Grove   | `grove`                                                                      | light, dark |
| `notret3-ocean`   | Ocean   | `ocean`                                                                      | light, dark |
| `notret3-ember`   | Ember   | `ember`                                                                      | light, dark |
| `notret3-iris`    | Iris    | `iris`                                                                       | light, dark |

The ids carry the `notret3-` prefix (plain `ember` is taken by `plugins/themes`) and the names are NOTREcode's own: the
pack carries no T3 wordmark, logo or "T3 Code"/"T3 Chat" name (plan N3).

## Role mapping

Each t3code colour role lands on NOTREcode's closest role. Where a t3code token has no NOTREcode counterpart, it is left
out rather than approximated with a wrong semantic.

| NOTREcode role | t3code token                            | Notes                                                                               |
| -------------- | --------------------------------------- | ----------------------------------------------------------------------------------- |
| `bg`           | `canvas`                                | page background                                                                     |
| `panel`        | `sidebar`                               | paints `bg-sidebar` and `bg-code`; t3code's separate `codeBackground` has no role   |
| `raised`       | light: `surface`; dark: `surfaceRaised` | NOTREcode paints light `bg-muted` from `raised` and dark `bg-raised` from it        |
| `selected`     | `muted`                                 | paints dark `bg-muted`; unused in light                                             |
| `line`         | `border`                                | hairline                                                                            |
| `border`       | `input`                                 | stronger edge                                                                       |
| `borderStrong` | `input`                                 | `field-edge` is fitted to 3:1 by the design package                                 |
| `strong`       | `textMuted`                             | no t3code selection-edge token                                                      |
| `faint`        | `placeholder`                           |                                                                                     |
| `muted`        | `mutedForeground`                       |                                                                                     |
| `text`         | `text`                                  |                                                                                     |
| `accent`       | `accent`                                | t3code's `focus` is not carried: NOTREcode fits its focus ring from `accent` at 3:1 |
| `onAccent`     | `accentForeground`                      |                                                                                     |
| `success`      | `#10b981` (fixed)                       | t3code's `--success` is emerald-500 in `index.css`, outside the palette             |
| `warning`      | `warning`                               |                                                                                     |
| `danger`       | `error`                                 |                                                                                     |
| `info`         | `#3b82f6` (fixed)                       | t3code's `--info` is blue-500 in `index.css`, outside the palette                   |

Palette colours given as `oklch(...)` are converted to opaque sRGB `#rrggbb` by the port script; `@notrecode/design/theme`
then fits the text, status inks, field and selection edges, moving only OKLCH lightness. Status washes (`*-subtle`) and
inks (`*-ink`) are derived by the design package (12 % over the page) rather than copied from t3code's own
`errorSurface`, `errorForeground`, `warningSurface` and `warningForeground`. A palette document that leaves roles out
(the minimal t3code palette: only `canvas` and `accent` seeds and a few overrides) gets t3code's standard palette roles
for those appearance defaults; the six shipped documents carry every t3code role for both schemes.

### t3code tokens with no NOTREcode role

`chrome`, `toolbar`, `toolbarForeground`, `toolbarBorder`, `toolbarControl`, `toolbarControlForeground`,
`toolbarControlHover`, `surfaceOverlay`, `focus`, `secondary`, `secondaryForeground`, `secondaryLabel`,
`iconMuted`, `errorForeground`, `errorSurface`, `warningForeground`, `warningSurface`, `update`, `updateForeground`,
`updateSurface`, `accentSurface`, `accentSurfaceForeground`, `messageSurface`, `messageForeground`, `messageAction`,
`messageActionForeground`, `messageActionHover`, `codeBackground`, `codeForeground`, `searchMatchBackground`,
`searchMatchForeground`, `searchMatchActiveBackground`, `searchMatchActiveForeground`, `sidebarForeground`,
`sidebarMutedForeground`, `sidebarControlSurface`, `sidebarRowHover`, `sidebarRowActive`, `sidebarRowSelected`,
`sidebarBorder`, `terminalBackground`, `terminalForeground`, `terminalCursor`, `terminalSelection`,
`terminalScrollbar`, `terminalScrollbarHover`.

## Provenance

Ported from t3code `packages/shared/src/themePalettes.ts` @ `4ecc20bc96aaa95690cf0ad85d0d86a61ee68baa` (MIT,
Copyright (c) 2026 T3 Tools Inc.); the copyright notice and licence are kept in [NOTICE.md](NOTICE.md). Regenerate
`palettes/*.json` with:

```sh
node plugins/notret3-themes/scripts/port-t3code.ts <t3code checkout>
```

Screenshots live in `artifacts/` and are refreshed with `NOTRECODE_SCREENSHOTS=1` on a scratch instance
(`verify-notrecode`). The tests are:

```sh
pnpm exec vitest run plugins/notret3-themes
```
